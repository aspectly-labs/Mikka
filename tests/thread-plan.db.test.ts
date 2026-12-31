// Real isolated PostgreSQL: an Agent's live plan is read over all of its run's chunks, so a plan written before the
// newest transcript page still shows; it is the run owner's only.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { dbUrl, seedAgent, seedBot, seedIssue, seedWorkRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('live plan read', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 2 })
  const { readRunPlan } = await import('../lib/thread-plan-read')
  const { readLatestThreadCommandPayload, readThreadAvailableCommands, prepareThreadSlashMessage, prepareSelectedCodexPlan, setThreadCodexPlanSelection } = await import('../lib/thread-commands')
  const { readRunChain } = await import('../lib/threads/read')
  const { readLatestThreadHistory } = await import('../lib/thread-history-read')
  const { THREAD_HISTORY_PAGE_SIZE } = await import('../lib/thread-history')
  const { freezeWorkerDefinition } = await import('../lib/agent-kit/worker')
  const workerDefinition = (harness: 'claude_code' | 'codex' | 'cursor') =>
    freezeWorkerDefinition({ harness, instructions: '', prompt: '', parent: null, executionId: null })
  t.after(() => pool.end())

  const owner = await seedUser(pool, 'plan-owner')
  const teammate = await seedUser(pool, 'plan-teammate')
  const stranger = await seedUser(pool, 'plan-stranger')
  const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: teammate, role: 'member' }])
  await seedWorkspace(pool, stranger, [{ userId: stranger, role: 'admin' }])
  const agent = await seedAgent(pool, owner, 'claude_code')
  const run = await seedWorkRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, status: 'running', agentDefinition: workerDefinition('claude_code') })
  const teammateRun = await seedWorkRun(pool, { userId: teammate, agentId: await seedAgent(pool, teammate, 'claude_code'), workspaceId: workspace.id, status: 'running', agentDefinition: workerDefinition('claude_code') })

  let seq = 0
  const insert = (runId: string, chunk: Record<string, unknown>) =>
    pool.query('INSERT INTO run_chunks (id,"runId",seq,chunk) VALUES ($1,$2,$3,$4)', [randomUUID(), runId, ++seq, JSON.stringify(chunk)])
  const todo = (id: string, items: [string, string][]) => ({ type: 'tool-input-available', toolCallId: id, toolName: 'TodoWrite',
    input: { todos: items.map(([content, status]) => ({ content, status, activeForm: content })) } })
  // The plan and a task the newer tools add, then more than a page of the run's words.
  const catalogue = { harness: 'claude_code', commands: [
    { name: 'compact', description: 'Compact the thread', _meta: { source: 'claude-code' } },
  ] }
  await insert(run, { type: 'data-available-commands', data: catalogue })
  await insert(run, todo('todo-1', [['Read the brief', 'completed'], ['Write the parser', 'in_progress'], ['Add tests', 'pending']]))
  await insert(run, { type: 'tool-output-available', toolCallId: 'todo-1', output: 'ok' })
  await insert(run, { type: 'tool-input-available', toolCallId: 'task-1', toolName: 'TaskCreate', input: { subject: 'Review', description: 'x' } })
  await insert(run, { type: 'tool-output-available', toolCallId: 'task-1', output: 'Task #1 created', planTask: { id: '1' } })
  await insert(run, { type: 'tool-input-available', toolCallId: 'read-1', toolName: 'Read', input: { file_path: 'a.ts' } })
  await insert(run, { type: 'tool-output-available', toolCallId: 'read-1', output: 'export {}' })
  for (let i = 0; i < THREAD_HISTORY_PAGE_SIZE + 10; i += 1) await insert(run, { type: 'text-delta', id: 'words', delta: `${i} ` })
  // A later update addresses the task the early create named.
  await insert(run, { type: 'tool-input-available', toolCallId: 'task-2', toolName: 'TaskUpdate', input: { taskId: '1', status: 'in_progress' } })
  await insert(teammateRun, todo('todo-t', [['Teammate step', 'pending']]))

  await t.test('a plan call older than the newest page still makes the plan', async () => {
    const page = await readLatestThreadHistory([run], undefined)
    assert.ok(!page.chunks.some(({ chunk }) => chunk.toolName === 'TodoWrite' || chunk.toolName === 'TaskCreate'), 'the newest page leaves the plan calls out')
    const plan = await readRunPlan(pool, { runId: run, ownerId: owner })
    assert.deepEqual(plan?.map(item => [item.text, item.status]), [
      ['Read the brief', 'completed'], ['Write the parser', 'in_progress'], ['Add tests', 'pending'], ['Review', 'in_progress'],
    ])
  })

  await t.test('the runtime catalogue stays available after it leaves the transcript page', async () => {
    const page = await readLatestThreadHistory([run], undefined)
    assert.ok(!page.chunks.some(({ chunk }) => chunk.type === 'data-available-commands'))
    assert.deepEqual(await readLatestThreadCommandPayload(pool, owner, [run]), catalogue)
    const { desktopActionOutputSchemas } = await import('../lib/desktop-rpc/output-schemas')
    const output = await readThreadAvailableCommands(pool, owner, run)
    assert.equal(desktopActionOutputSchemas['agents.getThreadCommands']?.safeParse(output).success, true)
    assert.equal(await readLatestThreadCommandPayload(pool, teammate, [run]), null)
    assert.equal(await readLatestThreadCommandPayload(pool, stranger, [run]), null)
  })

  await t.test('only the run owner reads it', async () => {
    assert.equal(await readRunPlan(pool, { runId: run, ownerId: teammate }), null, 'another member of the workspace')
    assert.equal(await readRunPlan(pool, { runId: run, ownerId: stranger }), null, 'someone in another workspace')
    assert.equal(await readRunPlan(pool, { runId: teammateRun, ownerId: owner }), null, "a foreign run, even one the reader's workspace holds")
    assert.equal(await readRunPlan(pool, { runId: randomUUID(), ownerId: owner }), null, 'a run that does not exist')
    assert.deepEqual((await readRunPlan(pool, { runId: teammateRun, ownerId: teammate }))?.map(item => item.text), ['Teammate step'])
  })

  await t.test('a Codex task only advertises Plan when it has a repository for the next run', async () => {
    const codex = await seedAgent(pool, owner)
    const issue = await seedIssue(pool, owner, workspace.id)
    const codingRun = await seedWorkRun(pool, { userId: owner, agentId: codex, workspaceId: workspace.id, issueId: issue, status: 'succeeded', agentDefinition: workerDefinition('codex') })
    await insert(codingRun, { type: 'data-available-commands', data: { harness: 'codex', commands: [
      { name: 'plan', description: 'Plan the work', _meta: { source: 'codex' } },
    ] } })
    const menuHasPlan = async () => (await readThreadAvailableCommands(pool, owner, codingRun))?.commands.some(command => command.name === 'plan')
    assert.equal(await menuHasPlan(), false)
    await assert.rejects(prepareThreadSlashMessage(pool, owner, codingRun, '/plan Verify the fixture'), { code: 'threadDeliveryUnavailable' })
    const device = randomUUID(), repository = randomUUID()
    await pool.query('INSERT INTO devices (id,"ownerId",name) VALUES ($1,$2,$3)', [device, owner, 'Plan test device'])
    await pool.query('INSERT INTO device_repos (id,"deviceId","userId","repoPath") VALUES ($1,$2,$3,$4)', [repository, device, owner, '/tmp/plan-fixture'])
    await pool.query('UPDATE agent_runs SET "deviceRepoId"=$2 WHERE id=$1', [codingRun, repository])
    assert.equal(await menuHasPlan(), false)
    const other = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const bind = async (id: string) => pool.query('INSERT INTO computer_run_bindings ("runId","botId","workspaceId","ownerId") VALUES ($1,$2,$3,$4)',
      [codingRun, await seedBot(pool, id, owner), id, owner])
    await bind(workspace.id)
    assert.equal(await menuHasPlan(), true)
    await pool.query('DELETE FROM computer_run_bindings WHERE "runId"=$1', [codingRun])
    await bind(other.id)
    assert.equal(await menuHasPlan(), false, 'another workspace cannot supply the repository')
    await pool.query('UPDATE device_repos SET "remoteUrl"=$2 WHERE id=$1', [repository, 'https://github.com/mikka-e2e/core-loop'])
    assert.equal(await menuHasPlan(), true)
    const prepared = await prepareThreadSlashMessage(pool, owner, codingRun, '/plan Verify the fixture')
    assert.deepEqual(prepared.kind === 'send' && prepared.control, { kind: 'plan', task: 'Verify the fixture' })
    await pool.query('UPDATE agent_runs SET "threadRelation"=$2 WHERE id=$1', [codingRun, 'subagent'])
    assert.equal(await menuHasPlan(), false, 'read-only subagents do not offer the plan command')
  })

  await t.test('Cursor does not inherit Claude Code commands', async () => {
    const runId = await seedWorkRun(pool, { userId: owner, workspaceId: workspace.id, agentId: await seedAgent(pool, owner, 'cursor'), agentDefinition: workerDefinition('cursor') })
    const menu = await readThreadAvailableCommands(pool, owner, runId)
    assert.equal(menu?.harness, 'cursor')
    assert.equal(menu?.commands.some(command => command._meta.source === 'claude-code'), false)
  })

  for (const [harness, source] of [['codex', 'codex'], ['claude_code', 'mikka']] as const) await t.test(`a ${harness} Plan selection follows only the owner’s original chain`, async () => {
    const agentId = await seedAgent(pool, owner, harness)
    const issue = await seedIssue(pool, owner, workspace.id)
    const scope = { userId: owner, agentId, workspaceId: workspace.id, issueId: issue, agentDefinition: workerDefinition(harness) }
    const root = await seedWorkRun(pool, scope)
    const otherThread = await seedWorkRun(pool, scope)
    const device = randomUUID(), repository = randomUUID()
    await pool.query('INSERT INTO devices (id,"ownerId",name) VALUES ($1,$2,$3)', [device, owner, 'Plan selection fixture'])
    await pool.query('INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl") VALUES ($1,$2,$3,$4,$5)',
      [repository, device, owner, '/tmp/plan-selection-fixture', 'https://github.com/mikka-e2e/core-loop'])
    await pool.query('UPDATE agent_runs SET "deviceRepoId"=$2 WHERE id=$1', [root, repository])
    if (harness === 'claude_code') {
      await insert(root, { type: 'data-available-commands', data: { harness, commands: [
        { name: 'plan', description: 'An installed skill', _meta: { source: 'skill' } },
      ] } })
      await assert.rejects(setThreadCodexPlanSelection(pool, owner, root, true), { code: 'threadDeliveryUnavailable' })
      await assert.rejects(prepareThreadSlashMessage(pool, owner, root, '/plan Review the fixture'), { code: 'threadDeliveryUnavailable' })
    }
    await insert(root, { type: 'data-available-commands', data: { harness, commands: [
      { name: 'plan', description: 'Plan the work', _meta: { source } },
    ] } })
    assert.equal((await readRunChain(pool, owner, root))?.codexPlanEnabled, undefined)
    await assert.rejects(setThreadCodexPlanSelection(pool, teammate, root, true), { code: 'runNotFound' })
    assert.deepEqual(await setThreadCodexPlanSelection(pool, owner, root, true), { enabled: true })
    assert.equal((await readRunChain(pool, owner, root))?.codexPlanEnabled, true)
    assert.equal((await readRunChain(pool, owner, otherThread))?.codexPlanEnabled, undefined)

    const { rows: [binding] } = await pool.query('SELECT thread_id FROM agent_runs WHERE id=$1', [root])
    const child = await seedWorkRun(pool, { ...scope, threadId: binding.thread_id })
    await pool.query('UPDATE agent_runs SET "deviceRepoId"=$2,"continuesRunId"=$3 WHERE id=$1', [child, repository, root])
    assert.equal((await readRunChain(pool, owner, child))?.codexPlanEnabled, true)
    const task = 'Check the earlier plan against this repository'
    assert.deepEqual(await prepareSelectedCodexPlan(pool, owner, child, task), { kind: 'plan', task })
    await assert.rejects(prepareSelectedCodexPlan(pool, owner, root, task), { code: 'threadDeliveryUnavailable' })
    await pool.query('UPDATE agent_runs SET status=$2 WHERE id=$1', [child, 'running'])
    await assert.rejects(prepareSelectedCodexPlan(pool, owner, child, task), { code: 'threadDeliveryUnavailable' })
    await assert.rejects(setThreadCodexPlanSelection(pool, owner, child, true), { code: 'threadDeliveryUnavailable' })
    assert.deepEqual(await setThreadCodexPlanSelection(pool, owner, child, false), { enabled: false })
    assert.equal((await readRunChain(pool, owner, root))?.codexPlanEnabled, undefined)
  })

  await t.test('a run without plan calls has none', async () => {
    const quiet = await seedWorkRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, status: 'running', agentDefinition: workerDefinition('claude_code') })
    await insert(quiet, { type: 'text-delta', id: 'w', delta: 'hi' })
    assert.equal(await readRunPlan(pool, { runId: quiet, ownerId: owner }), null)
  })
})

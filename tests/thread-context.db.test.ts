import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { pool } from '../lib/db'
import { factoryThreadTurns } from '../lib/db/schema'
import { createWorkspaceSecret } from '../lib/secrets/store'
import { readThreadScope, readThreadTranscript } from '../lib/threads/thread-context'
import { createThread } from '../lib/threads/store'
import { dbUrl, seedAgent, seedBoundBot, seedIssue, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

async function seedTurn(input: {
  threadId: string
  ownerId: string
  workspaceId: string
  botId: string
  environmentId: string
  message: string
  response?: string | null
  outcome?: 'answer' | 'question' | 'execution' | 'cancelled' | 'failed' | null
  repositoryKey?: string
  workerRunId?: string | null
  createdAt: Date
  finishedAt?: Date | null
}) {
  const attemptId = randomUUID()
  const outcome = input.outcome ?? null
  const finishedAt = outcome ? (input.finishedAt ?? input.createdAt) : null
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existing = await client.query<{ id: string; nextPos: number }>(
      `SELECT ft.id, coalesce(max(fa.position), 0) + 1 AS "nextPos"
       FROM factory_tasks ft LEFT JOIN factory_attempts fa ON fa."taskId"=ft.id
       WHERE ft."threadId"=$1 GROUP BY ft.id LIMIT 1`,
      [input.threadId],
    )
    const taskId = existing.rows[0]?.id ?? randomUUID()
    const pos = existing.rows[0]?.nextPos ?? 1
    if (!existing.rows[0]) {
      await client.query(
        `INSERT INTO factory_tasks (id,"userId","workspaceId","threadId","botId",route,stage,status,"attemptId",reason)
         VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,'clarify','passed',$6,'foreman')`,
        [taskId, input.ownerId, input.workspaceId, input.threadId, input.botId, attemptId],
      )
    } else {
      await client.query(`UPDATE factory_tasks SET "attemptId"=$2 WHERE id=$1`, [taskId, attemptId])
    }
    await client.query(
      `INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,reason,"createdAt","finishedAt")
       VALUES ($1,$2,'clarify',$3,$3,'passed','foreman',$4,$5)`,
      [attemptId, taskId, pos, input.createdAt, finishedAt],
    )
    await client.query(
      `INSERT INTO factory_thread_turns
        (attempt_id,thread_id,owner_id,workspace_id,bot_id,environment_id,request_id,request_hash,
         message,settings,runtime,outcome,response,worker_run_id,created_at,finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16)`,
      [
        attemptId, input.threadId, input.ownerId, input.workspaceId, input.botId, input.environmentId,
        randomUUID(), 'hash-' + attemptId, input.message,
        JSON.stringify(input.repositoryKey ? { repositoryKey: input.repositoryKey } : {}),
        JSON.stringify({ harness: 'ai_sdk', model: 'gpt-5.4' }),
        outcome, input.response ?? null, input.workerRunId ?? null, input.createdAt, finishedAt,
      ],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
  return attemptId
}

async function botEnvironmentId(botId: string): Promise<string> {
  const { rows: [row] } = await pool.query<{ environmentId: string }>('SELECT "environmentId" FROM bots WHERE id=$1', [botId])
  assert.ok(row?.environmentId)
  return row.environmentId
}

test('unified ThreadContext primitive enforces tenant/anchor boundaries, chronological merge, secret masking and truncation', { skip: !dbUrl }, async t => {
  const savedKey = process.env.WORKSPACE_SECRETS_KEY
  process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString('hex')
  t.after(() => {
    if (savedKey === undefined) delete process.env.WORKSPACE_SECRETS_KEY
    else process.env.WORKSPACE_SECRETS_KEY = savedKey
  })

  const ownerId = await seedUser(pool, 'tc-owner')
  const outsiderId = await seedUser(pool, 'tc-outsider')
  const workspace = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }])
  const otherWorkspace = await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }])
  const actor = { ownerId, workspaceId: workspace.id }
  const botId = await seedBoundBot(pool, workspace.id, ownerId, { name: 'tc-bot' })
  const environmentId = await botEnvironmentId(botId)
  const agentId = await seedAgent(pool, ownerId)

  const workspaceSecret = 'sk_live_thread_ctx_' + randomBytes(10).toString('hex')
  await createWorkspaceSecret(ownerId, workspace.id, { name: 'THREAD_CTX_SECRET', kind: 'secret', value: workspaceSecret })

  const base = Date.now() - 60_000
  const at = (seconds: number) => new Date(base + seconds * 1000)

  await t.test('Foreman-only thread returns repositoryKey from factory_thread_turns.settings and masks secrets', async () => {
    const thread = await createThread(drizzle(pool), {
      workspaceId: workspace.id, ownerId, botId, environmentId, title: 'Foreman Q&A',
    })
    const attemptId = await seedTurn({
      threadId: thread.id, ownerId, workspaceId: workspace.id, botId, environmentId,
      message: `Inspect repo with API_KEY=inlineSecretValue999 and ${workspaceSecret}`,
      response: `Answer without launching worker; secret ${workspaceSecret} stays redacted.`,
      outcome: 'answer',
      repositoryKey: 'v2/github.com/acme/foreman-only',
      createdAt: at(1),
      finishedAt: at(2),
    })

    // Verify Drizzle factoryThreadTurns table matches the migrated PostgreSQL schema.
    const [stored] = await drizzle(pool).select().from(factoryThreadTurns).where(eq(factoryThreadTurns.attemptId, attemptId))
    assert.equal(stored?.threadId, thread.id)
    assert.equal(stored?.outcome, 'answer')

    const scope = await readThreadScope(pool, actor, thread.id)
    assert.ok(scope)
    assert.equal(scope.threadId, thread.id)
    assert.equal(scope.botId, botId)
    assert.equal(scope.environmentId, environmentId)
    assert.equal(scope.latestAttemptId, attemptId)
    assert.equal(scope.latestOutcome, 'answer')
    assert.equal(scope.latestRunId, null)
    assert.equal(scope.latestRunStatus, null)
    assert.equal(scope.repositoryKey, 'v2/github.com/acme/foreman-only')

    const snapshot = await readThreadTranscript(pool, actor, thread.id)
    assert.ok(snapshot)
    assert.equal(snapshot.truncated, false)
    assert.deepEqual(snapshot.entries.map(e => [e.source, e.role]), [
      ['foreman_message', 'user'],
      ['foreman_response', 'assistant'],
    ])
    for (const entry of snapshot.entries) {
      assert.ok(!entry.text.includes(workspaceSecret), 'workspace secret must be masked on Foreman-only threads')
      assert.ok(!entry.text.includes('inlineSecretValue999'), 'KEY=value pattern must be masked')
    }
  })

  await t.test('worker-backed thread merges Foreman turns and worker runs/messages in order with anchor slicing, masking and truncation', async () => {
    const issueId = await seedIssue(pool, ownerId, workspace.id)
    const thread = await createThread(drizzle(pool), {
      workspaceId: workspace.id, ownerId, botId, environmentId, issueId, title: 'Worker Thread',
    })
    const turn1Id = await seedTurn({
      threadId: thread.id, ownerId, workspaceId: workspace.id, botId, environmentId,
      message: 'First foreman prompt',
      response: 'First foreman reply',
      outcome: 'execution',
      repositoryKey: 'v2/github.com/acme/fallback-repo',
      createdAt: at(10),
      finishedAt: at(11),
    })
    const run1Id = await seedRun(pool, {
      userId: ownerId, workspaceId: workspace.id, agentId, botId, issueId, threadId: thread.id,
      status: 'succeeded',
      prompt: '[wrapper]Fix auth handler[/wrapper]',
      promptTaskStart: 9,
      promptTaskLength: 16,
      agentDefinition: { projectExecution: { repositoryKey: 'v2/github.com/acme/worker-repo' } } as never,
      report: { summary: `Patched auth using ${workspaceSecret}` },
      createdAt: at(12),
      finishedAt: at(15),
    })
    const ownerMsgId = randomUUID()
    const peerMsgId = randomUUID()
    // Give ownerMsgId explicit non-zero microseconds to verify PG microsecond-precision anchor matching.
    await pool.query(
      `INSERT INTO run_messages (id,"runId","userId",text,origin,"createdAt")
       VALUES ($1,$2,$3,$4,'owner',$5::timestamptz + interval '456 microseconds'),
              ($6,$2,$3,'Peer review observation','peer',$7)`,
      [ownerMsgId, run1Id, ownerId, `Owner follow-up TOKEN=ownerLeak777 ${workspaceSecret}`, at(13), peerMsgId, at(14)],
    )
    const turn2Id = await seedTurn({
      threadId: thread.id, ownerId, workspaceId: workspace.id, botId, environmentId,
      message: 'Second foreman follow-up',
      response: 'Second foreman answer',
      outcome: 'answer',
      createdAt: at(16),
      finishedAt: at(17),
    })
    const run2Id = await seedRun(pool, {
      userId: ownerId, workspaceId: workspace.id, agentId, botId, issueId, threadId: thread.id,
      status: 'running',
      prompt: 'Cleanup module',
      lastReply: 'Cleaned up module',
      lastReplyAt: at(19),
      createdAt: at(18),
    })

    const scope = await readThreadScope(pool, actor, thread.id)
    assert.ok(scope)
    assert.equal(scope.latestRunId, run2Id)
    assert.equal(scope.latestRunStatus, 'running')
    assert.equal(scope.latestAttemptId, turn2Id)
    assert.equal(scope.repositoryKey, 'v2/github.com/acme/worker-repo')

    // Full chronological transcript.
    const full = await readThreadTranscript(pool, actor, thread.id)
    assert.ok(full)
    assert.equal(full.truncated, false)
    assert.deepEqual(full.entries.map(e => [e.source, e.role]), [
      ['foreman_message', 'user'],
      ['foreman_response', 'assistant'],
      ['worker_prompt', 'user'],
      ['worker_message', 'user'],
      ['worker_message', 'system'],
      ['worker_reply', 'assistant'],
      ['foreman_message', 'user'],
      ['foreman_response', 'assistant'],
      ['worker_prompt', 'user'],
      ['worker_reply', 'assistant'],
    ])
    assert.equal(full.entries[2].text, 'Fix auth handler')
    assert.equal(full.entries[9].text, 'Cleaned up module')
    for (const entry of full.entries) {
      assert.ok(!entry.text.includes(workspaceSecret))
      assert.ok(!entry.text.includes('ownerLeak777'))
    }

    // Anchor: foreman_turn cuts inclusively at turn1.
    const atTurn1 = await readThreadTranscript(pool, actor, thread.id, { anchor: { kind: 'foreman_turn', attemptId: turn1Id } })
    assert.ok(atTurn1)
    assert.deepEqual(atTurn1.entries.map(e => e.source), ['foreman_message', 'foreman_response'])
    assert.equal(atTurn1.entries.at(-1)?.attemptId, turn1Id)

    // Anchor: worker_message cuts inclusively at microsecond-stamped ownerMsgId.
    const atMsg = await readThreadTranscript(pool, actor, thread.id, { anchor: { kind: 'worker_message', messageId: ownerMsgId } })
    assert.ok(atMsg)
    assert.deepEqual(atMsg.entries.map(e => e.source), [
      'foreman_message', 'foreman_response', 'worker_prompt', 'worker_message',
    ])
    assert.equal(atMsg.entries.at(-1)?.messageId, ownerMsgId)

    // Anchor: worker_run cuts inclusively at run1's reply (excluding turn2 & run2).
    const atRun1 = await readThreadTranscript(pool, actor, thread.id, { anchor: { kind: 'worker_run', runId: run1Id } })
    assert.ok(atRun1)
    assert.deepEqual(atRun1.entries.map(e => e.source), [
      'foreman_message', 'foreman_response', 'worker_prompt', 'worker_message', 'worker_message', 'worker_reply',
    ])
    assert.equal(atRun1.entries.at(-1)?.runId, run1Id)

    // Truncation: maxEntries trims oldest entries while preserving anchor entry.
    const cappedEntries = await readThreadTranscript(pool, actor, thread.id, {
      anchor: { kind: 'worker_message', messageId: ownerMsgId },
      maxEntries: 2,
    })
    assert.ok(cappedEntries)
    assert.equal(cappedEntries.truncated, true)
    assert.equal(cappedEntries.entries.length, 2)
    assert.deepEqual(cappedEntries.entries.map(e => e.source), ['worker_prompt', 'worker_message'])
    assert.equal(cappedEntries.entries[1].messageId, ownerMsgId)

    // Truncation: maxChars trims oldest entries first and keeps anchor entry intact even when anchor exceeds maxChars.
    const cappedChars = await readThreadTranscript(pool, actor, thread.id, {
      anchor: { kind: 'worker_message', messageId: ownerMsgId },
      maxChars: 12,
    })
    assert.ok(cappedChars)
    assert.equal(cappedChars.truncated, true)
    assert.equal(cappedChars.entries.length, 1)
    assert.equal(cappedChars.entries[0].messageId, ownerMsgId)
    assert.equal(cappedChars.entries[0].text, atMsg.entries.at(-1)?.text)
  })

  await t.test('fails closed on foreign tenant, archived thread/bot, deleted thread/issue, and foreign/deleted anchors', async () => {
    const issueId = await seedIssue(pool, ownerId, workspace.id)
    const threadA = await createThread(drizzle(pool), { workspaceId: workspace.id, ownerId, botId, environmentId, issueId })
    const threadB = await createThread(drizzle(pool), { workspaceId: workspace.id, ownerId, botId, environmentId })

    const turnB = await seedTurn({
      threadId: threadB.id, ownerId, workspaceId: workspace.id, botId, environmentId,
      message: 'Other thread turn', response: 'Other reply', outcome: 'answer', createdAt: at(20), finishedAt: at(21),
    })
    const runB = await seedRun(pool, {
      userId: ownerId, workspaceId: workspace.id, agentId, botId, threadId: threadB.id, prompt: 'Other run', createdAt: at(22),
    })
    const msgB = randomUUID()
    await pool.query(`INSERT INTO run_messages (id,"runId","userId",text) VALUES ($1,$2,$3,'Other msg')`, [msgB, runB, ownerId])

    const runA = await seedRun(pool, {
      userId: ownerId, workspaceId: workspace.id, agentId, botId, issueId, threadId: threadA.id, prompt: 'Thread A run', createdAt: at(23),
    })
    const deletedRunA = await seedRun(pool, {
      userId: ownerId, workspaceId: workspace.id, agentId, botId, issueId, threadId: threadA.id,
      prompt: 'Deleted run', deletedAt: at(24), createdAt: at(24),
    })
    const deletedMsgA = randomUUID()
    await pool.query(`INSERT INTO run_messages (id,"runId","userId",text) VALUES ($1,$2,$3,'Deleted msg')`, [deletedMsgA, deletedRunA, ownerId])

    // Foreign owner / foreign workspace / malformed IDs -> null.
    assert.equal(await readThreadScope(pool, { ownerId: outsiderId, workspaceId: workspace.id }, threadA.id), null)
    assert.equal(await readThreadTranscript(pool, { ownerId: outsiderId, workspaceId: workspace.id }, threadA.id), null)
    assert.equal(await readThreadScope(pool, { ownerId, workspaceId: otherWorkspace.id }, threadA.id), null)
    assert.equal(await readThreadScope(pool, actor, 'not-a-uuid'), null)

    // Foreign anchors / deleted-run anchors / missing anchors -> null.
    assert.equal(await readThreadTranscript(pool, actor, threadA.id, { anchor: { kind: 'foreman_turn', attemptId: turnB } }), null)
    assert.equal(await readThreadTranscript(pool, actor, threadA.id, { anchor: { kind: 'worker_message', messageId: msgB } }), null)
    assert.equal(await readThreadTranscript(pool, actor, threadA.id, { anchor: { kind: 'worker_run', runId: runB } }), null)
    assert.equal(await readThreadTranscript(pool, actor, threadA.id, { anchor: { kind: 'worker_run', runId: deletedRunA } }), null)
    assert.equal(await readThreadTranscript(pool, actor, threadA.id, { anchor: { kind: 'worker_message', messageId: deletedMsgA } }), null)
    assert.equal(await readThreadTranscript(pool, actor, threadA.id, { anchor: { kind: 'worker_run', runId: randomUUID() } }), null)
    assert.equal(await readThreadTranscript(pool, actor, threadA.id, { anchor: { kind: 'worker_message', messageId: 'bad-id' } }), null)

    // Soft-deleting the parent issue hides the thread.
    await pool.query(`UPDATE issues SET content='{"attrs":{"mikka":{"deletedAt":"2026-10-01"}}}' WHERE id=$1`, [issueId])
    assert.equal(await readThreadScope(pool, actor, threadA.id), null)
    await pool.query(`UPDATE issues SET content='{"type":"doc"}' WHERE id=$1`, [issueId])
    assert.ok(await readThreadScope(pool, actor, threadA.id))

    // Soft-deleting every run on the thread fails closed.
    await pool.query(`UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1`, [runA])
    assert.equal(await readThreadScope(pool, actor, threadA.id), null)
    assert.equal(await readThreadTranscript(pool, actor, threadA.id), null)

    // Archiving a thread fails closed.
    await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [threadB.id])
    assert.equal(await readThreadScope(pool, actor, threadB.id), null)

    // Archiving the bot fails closed.
    const archivedBot = await seedBoundBot(pool, workspace.id, ownerId, { name: 'tc-archived-bot' })
    const archivedEnv = await botEnvironmentId(archivedBot)
    const threadC = await createThread(drizzle(pool), { workspaceId: workspace.id, ownerId, botId: archivedBot, environmentId: archivedEnv })
    assert.ok(await readThreadScope(pool, actor, threadC.id))
    await pool.query('UPDATE bots SET "archivedAt"=now() WHERE id=$1', [archivedBot])
    assert.equal(await readThreadScope(pool, actor, threadC.id), null)
  })
})

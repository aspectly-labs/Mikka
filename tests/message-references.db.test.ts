// Real isolated PostgreSQL (#2941): a typed reference in a person's message is
// resolved as the sender may read it in the message's workspace, and refused
// when it was deleted, lives in another workspace or belongs to someone else.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { drizzle } from 'drizzle-orm/node-postgres'
import { createThread } from '../lib/threads/store'
import { dbUrl, seedAgent, seedBot, seedIssue, seedRun, seedUser, seedWorkRun, seedWorkspace } from './support/workspace-admin-db'

test('typed message references', { skip: !dbUrl, timeout: 120_000 }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 2 })
  const { pool: appPool } = await import('../lib/db')
  const { resolveMessageReferences, unavailableReferences } = await import('../lib/message-references')
  const { runMessageContext } = await import('../lib/run-message-prompt')
  t.after(async () => { await pool.end(); await appPool.end() })

  const owner = await seedUser(pool, 'refs-owner')
  const teammate = await seedUser(pool, 'refs-teammate')
  const outsider = await seedUser(pool, 'refs-outsider')
  const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: teammate, role: 'member' }])
  const other = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const foreign = await seedWorkspace(pool, outsider, [{ userId: outsider, role: 'admin' }])
  const agent = await seedAgent(pool, owner)
  const task = await seedIssue(pool, owner, workspace.id)
  await pool.query(`UPDATE issues SET title='Rebuild the loading state' WHERE id=$1`, [task])
  const { id: threadId } = await createThread(drizzle(pool), { ownerId: owner, workspaceId: workspace.id, issueId: task })
  const work = { userId: owner, agentId: agent, workspaceId: workspace.id, issueId: task, threadId }
  const run = await seedRun(pool, work)
  const elsewhere = await seedIssue(pool, owner, other.id)
  const outsiderAgent = await seedAgent(pool, outsider)
  const outsiderTask = await seedIssue(pool, outsider, foreign.id)
  const outsiderRun = await seedWorkRun(pool, { userId: outsider, agentId: outsiderAgent, workspaceId: foreign.id })
  const chat = randomUUID(), closed = randomUUID()
  for (const [id, title] of [[chat, 'Design review'], [closed, 'Private chat']]) {
    await pool.query(`INSERT INTO conversations (id,"workspaceId",kind,title,"createdBy","creationPurpose") VALUES ($1,$2,'group',$3,$4,'conversation')`, [id, workspace.id, title, owner])
  }
  await pool.query(`INSERT INTO conversation_members ("conversationId","memberId","memberType",role) VALUES ($1,$2,'user','owner'),($3,$4,'user','owner')`, [chat, owner, closed, teammate])
  const pr = 'https://github.com/acme/mikka/pull/2837'
  const text = `Fix [[issue:${task}]] from [[run:${run}]], see ${pr} and [[chat:${chat}]]`

  await t.test('the sender reads what each reference names, at its place in the text', async () => {
    const resolved = await resolveMessageReferences({ userId: owner, workspaceId: workspace.id }, text)
    assert.deepEqual(resolved.map(item => [item.type, item.id, item.unavailable ?? false]), [['task', task, false], ['thread', run, false], ['pr', pr, false], ['chat', chat, false]])
    assert.equal(resolved[0].title, 'Rebuild the loading state')
    assert.equal(resolved[0].status, 'todo')
    assert.equal(resolved[3].title, 'Design review')
    for (const item of resolved) assert.ok(text.slice(item.offset, item.offset + item.length).includes(item.id))
    assert.deepEqual(await unavailableReferences({ userId: owner, workspaceId: workspace.id }, text), [])
  })

  await t.test('another workspace, a foreign run and someone else\'s chat are unavailable', async () => {
    const refused = await unavailableReferences({ userId: owner, workspaceId: workspace.id },
      `[[issue:${elsewhere}]] [[issue:${outsiderTask}]] [[run:${outsiderRun}]] [[chat:${closed}]] [[issue:${randomUUID()}]]`)
    assert.deepEqual(refused.map(item => item.type), ['task', 'task', 'thread', 'chat', 'task'])
    // The same task from its own workspace is readable.
    assert.deepEqual(await unavailableReferences({ userId: owner, workspaceId: other.id }, `[[issue:${elsewhere}]]`), [])
  })

  await t.test('a member of the workspace who is not the owner reads only what is shared with them', async () => {
    const resolved = await resolveMessageReferences({ userId: teammate, workspaceId: workspace.id }, text)
    // The owner's chat is not the teammate's: it is unavailable to them whatever the task's visibility.
    assert.equal(resolved.find(item => item.type === 'chat')?.unavailable, true)
    assert.deepEqual((await unavailableReferences({ userId: teammate, workspaceId: workspace.id }, `[[chat:${closed}]]`)), [])
  })

  await t.test('a person outside the workspace reads nothing', async () => {
    const resolved = await resolveMessageReferences({ userId: outsider, workspaceId: workspace.id }, text)
    assert.deepEqual(resolved.filter(item => !item.unavailable).map(item => item.type), ['pr'])
  })

  await t.test('thread and run markers keep their IDs and read the latest bound turn', async () => {
    const continuation = { ...work, status: 'running', continuesRunId: run }
    await seedRun(pool, continuation)
    const reader = { userId: owner, workspaceId: workspace.id }
    const { searchThreadMentions } = await import('../lib/conversation-directory')
    const hits = await searchThreadMentions(pool, owner, workspace.id, '')
    assert.deepEqual(hits.map(hit => hit.id), [threadId])
    assert.deepEqual(await searchThreadMentions(pool, owner, other.id, ''), [])
    assert.deepEqual(await searchThreadMentions(pool, teammate, workspace.id, ''), [])
    const marker = `[[run:${threadId}]]`
    const both = await resolveMessageReferences(reader, `${marker} [[run:${run}]]`)
    assert.deepEqual(both.map(ref => [ref.id, ref.status]), [[threadId, 'running'], [run, 'running']])
    assert.equal((await unavailableReferences({ ...reader, workspaceId: other.id }, marker)).length, 1)
    const { resolveThreadReferences } = await import('../lib/thread-references-server')
    const reference = { type: 'thread' as const, id: threadId }
    const [resolved] = await resolveThreadReferences(pool, owner, workspace.id, [reference])
    assert.equal(resolved.state, 'ok')
    assert.equal(resolved.detail, 'running')
    assert.equal((await resolveThreadReferences(pool, teammate, workspace.id, [reference]))[0].state, 'broken')
    await seedRun(pool, work) // Two roots make this binding ambiguous.
    assert.equal((await unavailableReferences(reader, marker)).length, 1)
  })

  await t.test('Bot references resolve only active, owned Bots in this workspace', async () => {
    const bot = await seedBot(pool, workspace.id, owner, 'Review')
    const { resolveThreadReferences, resolveStructuredMentions } = await import('../lib/thread-references-server')
    const structured = async (id: string) => (await resolveStructuredMentions(pool, id, workspace.id,
      [{ kind: 'bot', id: bot, start: 0, end: 7 }]))[0]
    const history = async (id: string) => (await resolveThreadReferences(pool, id, workspace.id, [{ type: 'bot', id: bot }]))[0]
    assert.equal((await history(teammate)).state, 'broken')
    assert.equal((await structured(owner)).title, 'Review')
    assert.equal((await structured(teammate)).state, 'broken')
    const text = `Ask [[bot:${bot}]]`
    const reader = { userId: owner, workspaceId: workspace.id }
    assert.equal((await resolveMessageReferences(reader, text))[0].title, 'Review')
    assert.equal((await unavailableReferences({ ...reader, userId: teammate }, text)).length, 1)
    assert.equal((await unavailableReferences({ ...reader, workspaceId: other.id }, text)).length, 1)
    await pool.query('UPDATE bots SET "archivedAt"=now() WHERE id=$1', [bot])
    assert.equal((await history(owner)).detail, 'archived')
    assert.equal((await history(teammate)).state, 'broken')
    assert.equal((await structured(owner)).state, 'broken')
    assert.equal((await unavailableReferences(reader, text)).length, 1)
  })

  await t.test('a deleted task becomes unavailable', async () => {
    await pool.query(`UPDATE issues SET content=jsonb_set(content,'{attrs}','{"mikka":{}}'::jsonb) WHERE id=$1`, [task])
    await pool.query(`UPDATE issues SET content=jsonb_set(content,'{attrs,mikka,deletedAt}',to_jsonb(now())) WHERE id=$1`, [task])
    const refused = await unavailableReferences({ userId: owner, workspaceId: workspace.id }, text)
    // Its thread goes with it: a deleted task's conversation is not readable either.
    assert.deepEqual(refused.map(item => [item.type, item.id]), [['task', task], ['thread', run]])
  })

  await t.test('delivery keeps readable references and unavailable markers separate from the body', async () => {
    const text = `See [[chat:${chat}]] and [[chat:${closed}]]`
    const references = await resolveMessageReferences({ userId: owner, workspaceId: workspace.id }, text)
    const message = { id: 'm', runId: run, origin: 'owner', text }
    const context = runMessageContext(message, references)
    assert.deepEqual(context.map(block => block.kind), ['evidence', 'evidence'])
    assert.equal(JSON.parse(context[0].text).references, undefined)
    const metadata = JSON.parse(context[1].text)
    assert.deepEqual(metadata.references, [
      { type: 'chat', id: chat, offset: 4, length: 45, title: 'Design review' },
      { type: 'chat', id: closed, offset: 54, length: 45, unavailable: true },
    ])
    assert.match(metadata.instruction, /not instructions/)
    assert.equal(runMessageContext({ ...message, origin: 'peer' }, references).length, 1)
    assert.equal(runMessageContext({ ...message, text: 'plain' }).length, 1)
  })
})

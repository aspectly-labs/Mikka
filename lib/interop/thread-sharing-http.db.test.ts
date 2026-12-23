import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { basePath } from '@mikka/protocol/app-paths'
import { Pool } from 'pg'
import { dbUrl, seedAgent, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

test('the mounted Thread transcript respects a private named account grant, revocation and Workspace scope', {
  skip: !dbUrl, timeout: 60_000,
}, async t => {
  let outbound = 0
  t.mock.method(globalThis, 'fetch', (async () => {
    outbound++
    throw new Error('The Thread ACL fixture does not use external services')
  }) satisfies typeof fetch)
  t.after(() => assert.equal(outbound, 0))

  const observer = new Pool({ connectionString: dbUrl, max: 1, statement_timeout: 8_000 })
  const { db, pool, withDatabaseTransaction } = await import('../db')
  const { workspacePool } = await import('../workspace-db')
  t.after(() => Promise.all([observer.end(), pool.end(), workspacePool.end()]))
  const { agentRuns, runMessages, threads } = await import('../db/schema')
  const { withTaskWorkspace } = await import('../task-workspace')
  const { initializeWorkVisibility } = await import('../settings/work-creation')
  const { changeResourceAccess, readResourceManagementMetadata } = await import('../resource-access/store')
  const { hashPersonalAccessToken } = await import('../tokens/format')
  const { routes } = await import('../../apps/api/generated/routes')
  const { createApiHandler } = await import('../../apps/api/src/application')

  const source = routes.find(route => route.template === '/api/v1/threads/[runId]/messages')
  assert.ok(source)
  const application = createApiHandler([source])

  const owner = await seedUser(observer, 'named-thread-owner')
  const reader = await seedUser(observer, 'named-thread-reader')
  const unselected = await seedUser(observer, 'named-thread-other-member')
  const a = await seedWorkspace(observer, owner, [
    { userId: owner, role: 'admin' },
    { userId: reader, role: 'member' },
    { userId: unselected, role: 'member' },
  ])
  const b = await seedWorkspace(observer, reader, [{ userId: reader, role: 'admin' }])
  const aAgent = await seedAgent(observer, owner)
  const bAgent = await seedAgent(observer, reader)

  // Seed finished, Task-free work without starting a machine. Use the normal
  // creation-default service and do not provide a visibility override.
  async function work(actor: { userId: string; workspaceId: string }, agentId: string, text: string) {
    const threadId = randomUUID(), runId = randomUUID(), messageId = randomUUID()
    await withTaskWorkspace(actor.userId, actor.workspaceId, () => db.transaction(tx => withDatabaseTransaction(tx, async () => {
      await tx.insert(threads).values({ id: threadId, ownerId: actor.userId, workspaceId: actor.workspaceId })
      await tx.insert(agentRuns).values({
        id: runId, threadId, userId: actor.userId, workspaceId: actor.workspaceId, agentId, status: 'succeeded',
        outcome: 'done', finishedAt: new Date(),
      })
      assert.equal(await initializeWorkVisibility(tx, actor, { kind: 'thread', id: runId }), 'private')
      await tx.insert(runMessages).values({ id: messageId, runId, userId: actor.userId, text })
    })))
    return { threadId, runId, messageId, text }
  }
  const sourceActor = { userId: owner, workspaceId: a.id }
  const shared = await work(sourceActor, aAgent, 'Only the named member may see this fixture.')
  const sibling = await work(sourceActor, aAgent, 'A separate private Thread.')
  const ownInB = await work({ userId: reader, workspaceId: b.id }, bAgent, 'Positive control in the other Workspace.')

  // Ordinary scoped credentials for these synthetic accounts; no live
  // credentials, cookie fallback, or write scope.
  async function issueReadCredential(userId: string, workspaceId: string) {
    const pat = 'mkp_' + randomBytes(32).toString('base64url')
    await observer.query(
      'insert into personal_access_tokens (id,"userId","workspaceId",name,"tokenHash",hint,scopes) values ($1,$2,$3,$4,$5,$6,$7)',
      [randomUUID(), userId, workspaceId, 'Thread fixture read only', hashPersonalAccessToken(pat), pat.slice(-4), ['threads:read']],
    )
    return pat
  }
  const ownerA = await issueReadCredential(owner, a.id)
  const namedA = await issueReadCredential(reader, a.id)
  const otherA = await issueReadCredential(unselected, a.id)
  const namedB = await issueReadCredential(reader, b.id)

  const transcript = (pat: string, threadId: string) => application.fetch(new Request(
    'https://thread-fixture.example.invalid' + basePath + '/api/v1/threads/' + threadId + '/messages',
    { method: 'GET', headers: { authorization: 'Bearer ' + pat, accept: 'application/json' } },
  ))
  async function read(pat: string, thread: typeof shared) {
    const response = await transcript(pat, thread.threadId)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    const body = await response.json() as { threadId?: string; attempts: { messages: { text: string }[] }[] }
    assert.equal(body.threadId, thread.threadId)
    assert.deepEqual(body.attempts.flatMap(row => row.messages.map(message => message.text)), [thread.text])
  }
  async function denied(pat: string, threadId: string) {
    const response = await transcript(pat, threadId)
    assert.equal(response.status, 404)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(await response.json(), { error: 'interop_not_found' })
  }

  const ref = { kind: 'thread' as const, workspaceId: a.id, id: shared.runId }
  const ownerIdentity = { id: owner }
  const original = await readResourceManagementMetadata(ownerIdentity, ref)
  assert.ok(original)
  assert.equal(original.visibility, 'private')

  await read(ownerA, shared)
  await read(namedB, ownInB)
  await denied(namedA, shared.threadId)
  await denied(otherA, shared.threadId)

  // Named account share writer is currently an internal service precondition.
  // The browser's separate read-only link is not a named collaboration API.
  const granted = await changeResourceAccess(ownerIdentity, ref, {
    expectedRevision: original.revision, visibility: 'private', confirmExpansion: true,
    grants: [{ subjectId: reader, capabilities: ['canReadContent'] }],
  })
  assert.equal(granted.visibility, 'private')
  await read(namedA, shared)
  await denied(otherA, shared.threadId)
  await denied(namedA, sibling.threadId)
  await denied(namedB, shared.threadId)

  const revoked = await changeResourceAccess(ownerIdentity, ref, {
    expectedRevision: granted.revision, visibility: 'private', grants: [],
  })
  assert.equal(revoked.visibility, 'private')
  await denied(namedA, shared.threadId)
  await read(ownerA, shared)
  await read(namedB, ownInB)
  assert.deepEqual((await observer.query(
    'select id,text from run_messages where "runId"=$1', [shared.runId],
  )).rows, [{ id: shared.messageId, text: shared.text }], 'revocation preserves the stored Thread history')
})

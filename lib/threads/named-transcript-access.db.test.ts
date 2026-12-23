import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { enterprisePrincipal } from '../enterprise/principal'
import { tokenWorkspace } from '../tokens/principal'
import { dbUrl, seedAgent, seedIssue, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

test('named Work Thread text stays private-by-default and revokes exactly one reader, not Drive, Task, or execution', { skip: !dbUrl, timeout: 60_000 }, async t => {
  let outbound = 0
  t.mock.method(globalThis, 'fetch', (async () => { outbound++; throw new Error('This fixture is offline') }) satisfies typeof fetch)
  t.after(() => assert.equal(outbound, 0))
  const fixture = new Pool({ connectionString: dbUrl, max: 1, statement_timeout: 8_000 })
  const { db, pool, withDatabaseTransaction } = await import('../db')
  const { workspacePool } = await import('../workspace-db')
  t.after(() => Promise.all([fixture.end(), pool.end(), workspacePool.end()]))
  const { agentRuns, devices, runMessages, threads } = await import('../db/schema')
  const { withTaskWorkspace } = await import('../task-workspace')
  const { initializeWorkVisibility } = await import('../settings/work-creation')
  const { changeResourceAccess, resourceActionAllowed } = await import('../resource-access/store')
  const { THREAD_TRANSCRIPT_ACTION } = await import('../resource-access/contract')
  const { resolveDriveTarget } = await import('../interop/drive')
  const { changeNamedTranscriptReader, listNamedTranscriptReaders, readNamedThreadTranscript } = await import('./named-transcript-access')

  const [owner, alice, betty, untouched, foreign] = await Promise.all(['owner', 'alice', 'betty', 'same-role', 'foreign'].map(label => seedUser(fixture, 'transcript-' + label)))
  const a = await seedWorkspace(fixture, owner, [{ userId: owner, role: 'admin' }, { userId: alice, role: 'member' },
    { userId: betty, role: 'member' }, { userId: untouched, role: 'admin' }])
  const b = await seedWorkspace(fixture, foreign, [{ userId: foreign, role: 'admin' }, { userId: alice, role: 'member' }])
  const makeReader = async (id: string, workspaceId: string) => {
    const sessionId = randomUUID()
    await fixture.query(`insert into session (id,token,"userId","createdAt","updatedAt","expiresAt") values($1,$2,$3,now(),now(),now()+interval '3 hours')`, [sessionId, randomUUID(), id])
    return { id, [tokenWorkspace]: workspaceId, [enterprisePrincipal]: { kind: 'session' as const, sessionId } }
  }
  const [own, personA, secondA, unselectedAdmin, otherB] = await Promise.all([
    makeReader(owner, a.id), makeReader(alice, a.id), makeReader(betty, a.id), makeReader(untouched, a.id), makeReader(foreign, b.id),
  ])
  const personB = { ...personA, [tokenWorkspace]: b.id } // same session, different verified scope
  const agentId = await seedAgent(fixture, owner)
  const deviceId = randomUUID()
  const lease = new Date(Date.now() + 3_600_000)
  const creation = { userId: owner, workspaceId: a.id }
  const parent = await seedIssue(fixture, owner, a.id)
  await fixture.query(`update resource_access_policies set visibility='private' where kind='task' and id=$1`, [parent])

  async function work(issueId: string | null, running = false) {
    const threadId = randomUUID(), runId = randomUUID()
    await withTaskWorkspace(own, a.id, () => db.transaction(tx => withDatabaseTransaction(tx, async () => {
      if (running) await tx.insert(devices).values({ id: deviceId, ownerId: owner, name: 'Fixture executor' })
      await tx.insert(threads).values({ id: threadId, ownerId: owner, workspaceId: a.id, issueId })
      await tx.insert(agentRuns).values({ id: runId, threadId, userId: owner, workspaceId: a.id, agentId, issueId,
        status: running ? 'running' : 'succeeded', deviceId: running ? deviceId : null,
        machineAuthority: running, leaseExpiresAt: running ? lease : null, lastReply: 'A legitimate assistant reply', lastReplyAt: new Date('2026-01-02T12:00:00Z') })
      assert.equal(await initializeWorkVisibility(tx, creation, { kind: 'thread', id: runId }), 'private')
      await tx.insert(runMessages).values([
        { id: randomUUID(), runId, userId: owner, text: 'An ordinary owner message', createdAt: new Date('2026-01-02T11:00:00Z') },
        { id: randomUUID(), runId, userId: owner, text: 'Peer execution note, not transcript', origin: 'peer' },
      ])
    })))
    return { target: { workspaceId: a.id, threadId }, reference: { workspaceId: a.id, kind: 'thread' as const, id: runId }, runId }
  }
  const current = await work(null, true)
  const attached = await work(parent)
  await fixture.query(`insert into run_thread_shares(id,"runId","tokenHash","createdBy") values($1,$2,$3,$4)`, [randomUUID(), current.runId, 'fixture-not-a-link-hash', owner])
  const state = async () => ({
    execution: (await fixture.query(`select status,"deviceId","machineAuthority","stopRequestedAt","leaseExpiresAt","updatedAt"
      from agent_runs where id=$1`, [current.runId])).rows,
    oldLinks: (await fixture.query(`select id,"createdAt","revokedAt" from run_thread_shares order by id`)).rows,
    roles: (await fixture.query(`select "workspaceId","userId",status,role from mikka_workspace_members order by "workspaceId","userId"`)).rows,
    transcriptCount: (await fixture.query(`select count(*)::int from run_messages where "runId"=$1`, [current.runId])).rows[0].count,
  })
  const before = await state()
  assert.equal(before.execution[0].status, 'running')
  assert.equal(before.execution[0].machineAuthority, true)
  assert.equal(before.execution[0].leaseExpiresAt.toISOString(), lease.toISOString())
  const manage = (memberId: string, expectedRevision: number, action: 'grant' | 'revoke') =>
    changeNamedTranscriptReader(own, current.target, { memberId, expectedRevision, action })
  const list = () => listNamedTranscriptReaders(own, current.target)
  const denied = (identity: typeof own, target = current.target) => assert.rejects(readNamedThreadTranscript(identity, target), { code: 'runNotFound' })
  const threadView = { threadId: current.target.threadId, messages: [
    { author: 'owner', text: 'An ordinary owner message', at: '2026-01-02T11:00:00.000Z' },
    { author: 'assistant', text: 'A legitimate assistant reply', at: '2026-01-02T12:00:00.000Z' },
  ] }

  const initial = await list()
  assert.deepEqual(initial.memberIds, [])
  assert.deepEqual(await list(), initial, 'list never creates or changes a grant')
  assert.deepEqual(await state(), before)
  assert.deepEqual(await readNamedThreadTranscript(own, current.target), threadView)
  await denied(personA)
  await denied(unselectedAdmin)
  await assert.rejects(manage(foreign, initial.revision, 'grant'), { code: 'validationGeneric' })
  await assert.rejects(changeNamedTranscriptReader(unselectedAdmin, current.target, { memberId: alice, expectedRevision: initial.revision, action: 'grant' }), { code: 'runNotFound' })

  const first = await manage(alice, initial.revision, 'grant')
  const second = await manage(betty, first.revision, 'grant')
  assert.deepEqual(await list(), { revision: second.revision, memberIds: [alice, betty] })
  assert.deepEqual(await readNamedThreadTranscript(personA, current.target), threadView)
  assert.deepEqual(await readNamedThreadTranscript(secondA, current.target), threadView)
  await denied(personB)
  await denied(otherB)
  await denied(unselectedAdmin)
  await denied(personA, { ...current.target, threadId: current.runId })
  await denied({ ...personA, [enterprisePrincipal]: { kind: 'session', sessionId: randomUUID() } })
  assert.equal(await resourceActionAllowed(db, alice, current.reference, 'canReadContent'), false)
  assert.equal(await resourceActionAllowed(db, alice, current.reference, 'canSteer'), false)
  assert.equal(await resourceActionAllowed(db, alice, current.reference, 'canComment'), false)
  assert.equal(await resourceActionAllowed(db, alice, current.reference, 'canUseCredential'), false)
  const drive = { scope: 'thread', scopeId: current.target.threadId }
  assert.equal((await resolveDriveTarget({ kind: 'account', userId: owner, workspaceId: a.id, enterprise: own[enterprisePrincipal] }, drive, 'read')).scope, 'thread')
  await assert.rejects(resolveDriveTarget({ kind: 'account', userId: alice, workspaceId: a.id, enterprise: personA[enterprisePrincipal] }, drive, 'read'), { code: 'interop_not_found' })
  const attachedList = await listNamedTranscriptReaders(own, attached.target)
  await assert.rejects(changeNamedTranscriptReader(own, attached.target, { memberId: alice, expectedRevision: attachedList.revision, action: 'grant' }), { code: 'validationGeneric' })
  assert.equal(await resourceActionAllowed(db, alice, { workspaceId: a.id, kind: 'task', id: parent }, 'canReadContent'), false)
  assert.deepEqual(await listNamedTranscriptReaders(own, attached.target), attachedList, 'failed Task ancestry admission leaves no grant or revision')

  const expired = '2020-01-02T00:00:00.000Z'
  const olderGrant = await changeResourceAccess(own, current.reference, { expectedRevision: second.revision, visibility: 'private',
    grants: [{ subjectId: betty, capabilities: ['canReadContent'], expiresAt: expired }], confirmExpansion: true })
  assert.deepEqual(await readNamedThreadTranscript(secondA, current.target), threadView, 'expired broad permission does not expire the named transcript')
  assert.deepEqual((await list()).memberIds, [alice, betty], 'editing broad grants never erases named grants')
  await assert.rejects(manage(alice, second.revision, 'revoke'), { code: 'issueOutdated' })
  const afterAlice = await manage(alice, olderGrant.revision, 'revoke')
  await denied(personA)
  assert.deepEqual(await readNamedThreadTranscript(secondA, current.target), threadView)
  assert.deepEqual(await list(), { revision: afterAlice.revision, memberIds: [betty] })
  // The original ACL permits permission reductions during account deletion.
  // In a mixed row test each exact reduction under that existing write freeze.
  const legacyFirst = await work(null)
  const initialLegacy = await listNamedTranscriptReaders(own, legacyFirst.target)
  const mixedNamed = await changeNamedTranscriptReader(own, legacyFirst.target, { memberId: betty, expectedRevision: initialLegacy.revision, action: 'grant' })
  const mixed = await changeResourceAccess(own, legacyFirst.reference, { expectedRevision: mixedNamed.revision, visibility: 'private',
    grants: [{ subjectId: betty, capabilities: ['canReadContent'] }], confirmExpansion: true })
  await fixture.query(`insert into account_deletion_guards("subjectId","jobId") values($1,$2)`, [betty, randomUUID()])
  const namedRevoked = await manage(betty, afterAlice.revision, 'revoke')
  await denied(secondA)
  await assert.rejects(manage(betty, namedRevoked.revision, 'grant'), (error: unknown) => {
    return error instanceof Error && typeof error.cause === 'object' && error.cause !== null && 'code' in error.cause && error.cause.code === '55000'
  }, 'freezing still refuses new named authority')
  const broadRevoked = await changeResourceAccess(own, legacyFirst.reference, { expectedRevision: mixed.revision, visibility: 'private', grants: [] })
  assert.deepEqual(await listNamedTranscriptReaders(own, legacyFirst.target), { revision: broadRevoked.revision, memberIds: [betty] })
  assert.equal(await resourceActionAllowed(db, betty, legacyFirst.reference, 'canReadContent'), false)
  assert.deepEqual(await readNamedThreadTranscript(own, current.target), threadView)
  assert.deepEqual((await fixture.query(`select "subjectId",capabilities,"expiresAt" from resource_access_grants where "resourceKind"='thread' and "resourceId"=$1`, [current.runId])).rows,
    [{ subjectId: betty, capabilities: ['canReadContent'], expiresAt: new Date(expired) }], 'named revoke does not modify the independent legacy grant')
  assert.deepEqual(await state(), before, 'named changes do not stop, renew, wake, expand roles, or alter legacy links or retained history')
  const { rows: audit } = await fixture.query(`select "actorId",source,action,detail from resource_access_events
    where "resourceKind"='thread' and "resourceId"=$1 and action like 'grant_%' and source like 'thread_transcript_%' order by revision`, [current.runId])
  assert.deepEqual(audit.map(row => [row.actorId, row.source, row.detail.subjectId]), [
    [owner, 'thread_transcript_grant', alice], [owner, 'thread_transcript_grant', betty],
    [owner, 'thread_transcript_revoke', alice], [owner, 'thread_transcript_revoke', betty],
  ])
  assert.equal(audit[0].detail.capabilities[0], THREAD_TRANSCRIPT_ACTION)
})

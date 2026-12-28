import { seedFixtureWorkspace } from '../tests/helpers/task-workspace'
import { registeredTask } from '../tests/helpers/registered-task'
import { tokenWorkspace } from './tokens/principal'
import { issueWithMetadata, type IssueMetadata } from './issue-metadata'
import type { ActionErrorCode } from './action-result'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test, type TestContext } from 'node:test'

mock.module('@/lib/server-runtime/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }) } })
mock.module('@/lib/intl/i18n-server', { namedExports: { getLocale: async () => 'en', getTranslations: async () => Object.assign((code: string) => code, { has: () => true }) } })
import { isE2eTarget } from '../tests/helpers/e2e-target.mjs'

let hasDb = false
try {
  const target = new URL(process.env.E2E_DATABASE_URL ?? '')
  hasDb = isE2eTarget(target.href)
    && process.env.MIKKA_DATABASE_URL === process.env.E2E_DATABASE_URL
    && process.env.DATABASE_URL === process.env.E2E_DATABASE_URL
    && (!process.env.ORVILO_DATABASE_URL || process.env.ORVILO_DATABASE_URL === process.env.E2E_DATABASE_URL)
} catch { /* no eligible ephemeral service */ }
if (!hasDb && process.env.REQUIRE_DB === '1') throw new Error('REQUIRE_DB=1 but MIKKA_DATABASE_URL or DATABASE_URL is not set')

if (hasDb) {
  const { ownLiveRuntime } = await import('../tests/support/live-runtime')
  const { pool } = await import('./db')
  const { workspacePool } = await import('./workspace-db')
  await ownLiveRuntime(test)
  test.after(async () => { await Promise.all([pool.end(), workspacePool.end()]) })
}

const isolated = { skip: !hasDb && 'no isolated database' }

async function relations(t: TestContext) {
  const { and, eq, inArray } = await import('drizzle-orm')
  const { drizzle } = await import('drizzle-orm/node-postgres')
  const { db, pool } = await import('./db')
  const { issues, issueMembers, issueVersions, users } = await import('./db/schema')
  const { seedUser } = await import('../tests/support/workspace-admin-db')
  const { actAs } = await import('./acting-user')
  const { updateIssueRelation } = await import('../app/actions/issue-operations')
  const owner = await seedUser(pool, 'relation-owner')
  const member = await seedUser(pool, 'relation-member')
  const workspaceId = await seedFixtureWorkspace(pool, owner, 'team')
  await pool.query(`INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status)
    SELECT $1,id,name,email,'member','active' FROM "user" WHERE id=$2`, [workspaceId, member])
  const ids: string[] = []
  t.after(async () => {
    await db.delete(issueMembers).where(inArray(issueMembers.issueId, ids))
    await db.delete(issueVersions).where(inArray(issueVersions.issueId, ids))
    await db.delete(issues).where(inArray(issues.id, ids))
    await db.delete(users).where(inArray(users.id, [owner, member]))
  })
  async function task(metadata: Partial<IssueMetadata> = {}, { id = randomUUID(), userId = owner, tenant = workspaceId } = {}) {
    await registeredTask(pool, userId, tenant, id, client => drizzle(client).insert(issues).values({
      id, userId, workspaceId: tenant, scope: 'workspace', ownershipState: 'bound', linearSyncBlocked: true,
      title: 'Relation', status: 'todo', priority: 'normal', content: { type: 'doc', content: [], attrs: { mikka: metadata } },
    }))
    ids.push(id)
    return id
  }
  const snapshot = async () => ({
    tasks: await db.select().from(issues).where(inArray(issues.id, ids)).orderBy(issues.id),
    history: await db.select().from(issueVersions).where(inArray(issueVersions.issueId, ids)).orderBy(issueVersions.id),
  })
  type Kind = Parameters<typeof updateIssueRelation>[0]['kind']
  const edit = (id: string, kind: Kind, targetId: string | null, { actor = owner, revision = 1, remove = false } = {}) =>
    actAs({ id: actor, [tokenWorkspace]: workspaceId }, () => updateIssueRelation({ id, revision, kind, targetId, remove }))
  async function refused(error: ActionErrorCode, ...input: Parameters<typeof edit>) {
    const before = await snapshot()
    assert.equal((await edit(...input)).error, error, input[1])
    assert.deepEqual(await snapshot(), before, 'refusal leaves both tasks and history untouched')
  }
  async function persisted(id: string, revision = 2, actorId = owner) {
    const [row] = await db.select().from(issues).where(eq(issues.id, id))
    assert.equal(row.revision, revision)
    const versions = await db.select({ actorId: issueVersions.actorId, content: issueVersions.content, status: issueVersions.status })
      .from(issueVersions).where(and(eq(issueVersions.issueId, id), eq(issueVersions.revision, revision)))
    assert.deepEqual(versions, [{ actorId, content: row.content, status: row.status }])
    return issueWithMetadata(row)
  }
  async function saved(...input: Parameters<typeof edit>) {
    const result = await edit(...input)
    assert.ok('issue' in result, JSON.stringify(result))
    const row = await persisted(input[0], (input[3]?.revision ?? 1) + 1, input[3]?.actor)
    assert.equal(result.issue.id, row.id)
    assert.equal(result.issue.revision, row.revision)
    return row.metadata
  }
  return { pool, owner, member, workspaceId, task, edit, refused, saved, persisted, snapshot }
}

test('relation targets must be distinct, visible and owned by the same author', isolated, async t => {
  const { pool, owner, member, task, refused } = await relations(t)
  const a = await task()
  for (const kind of ['parent', 'child', 'blocks', 'blockedBy', 'duplicate', 'related'] as const) {
    await refused('issueSelfLink', a, kind, a)
    if (kind !== 'parent') await refused('issueTargetRequired', a, kind, null)
  }
  await refused('issueRelationInvalid', a, 'parent', 'not-a-uuid')
  await refused('issueNotFound', a, 'parent', randomUUID())
  await refused('issueNotFound', a, 'parent', await task({ deletedAt: new Date().toISOString() }))
  const otherAuthor = await task({}, { userId: member })
  const otherWorkspace = await task({}, { tenant: await seedFixtureWorkspace(pool, owner, 'team') })
  for (const kind of ['parent', 'blocks', 'related'] as const) {
    await refused('issueCrossOwner', a, kind, otherAuthor)
    await refused('issueNotFound', a, kind, otherWorkspace)
  }
})

test('parent and child edits reject direct and deep cycles but allow reparenting and clearing', isolated, async t => {
  const { task, refused, saved, persisted } = await relations(t)
  const a = await task(), b = await task({ parentId: a }), c = await task({ parentId: b })
  const d = await task({ parentId: c }), e = await task({ parentId: d })
  for (const descendant of [b, c, e]) {
    await refused('issueParentCycle', a, 'parent', descendant)
    await refused('issueParentCycle', descendant, 'child', a)
  }
  const sibling = await task({ parentId: a })
  assert.equal((await saved(b, 'parent', sibling)).parentId, sibling)
  assert.equal((await saved(d, 'parent', sibling)).parentId, sibling)
  assert.equal((await saved(b, 'parent', null, { revision: 2 })).parentId, null)
  const child = await task()
  await saved(a, 'child', child)
  assert.equal((await persisted(child)).metadata.parentId, a)
  const root = await task(), unrelated = await task({ blockedByIds: [root] })
  assert.equal((await saved(root, 'parent', unrelated)).parentId, unrelated)
})

test('blocking is directional, rejects cycles and permits idempotent edits and legacy cycle repair', isolated, async t => {
  const { task, refused, saved, persisted } = await relations(t)
  const a = await task(), b = await task({ blockedByIds: [a] })
  const c = await task({ blockedByIds: [b] }), d = await task({ blockedByIds: [c] })
  for (const descendant of [b, d]) {
    await refused('issueBlockCycle', a, 'blockedBy', descendant)
    await refused('issueBlockCycle', descendant, 'blocks', a)
  }
  const second = await task(), other = await task()
  assert.deepEqual((await saved(second, 'blockedBy', a)).blockedByIds, [a])
  await saved(second, 'blocks', other, { revision: 2 })
  assert.deepEqual((await persisted(other)).metadata.blockedByIds, [second])
  assert.deepEqual((await saved(b, 'blockedBy', a)).blockedByIds, [a])
  const legacy = randomUUID(), reverse = await task({ blockedByIds: [legacy] })
  await task({ blockedByIds: [reverse, a] }, { id: legacy })
  assert.deepEqual((await saved(legacy, 'blockedBy', a, { remove: true })).blockedByIds, [reverse])
})

test('duplicate cycles are independent of other relations and a committed duplicate closes its review session', isolated, async t => {
  const { pool, workspaceId, owner, task, refused, saved, persisted } = await relations(t)
  const { reviewSessionTransport } = await import('./coding-workspace/review-sessions')
  const close = t.mock.method(reviewSessionTransport, 'close', async () => {})
  const a = await task(), b = await task({ duplicateOfId: a }), c = await task({ duplicateOfId: b })
  const lease = randomUUID()
  await pool.query(`INSERT INTO coding_review_sessions (id,kind,"taskId","runId","ownerId","workspaceId","deviceId","repoId","deviceTokenId",
      "bindingId","sandboxId","machineEpoch","machineOperationId","credentialKind","credentialId","expiresAt")
    VALUES ($1,'terminal',$2,gen_random_uuid(),$3,$4,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),
      repeat('a',64),'test',1,gen_random_uuid(),'session','test',clock_timestamp()+interval '2 minutes')`, [lease, a, owner, workspaceId])
  await refused('issueDuplicateCycle', a, 'duplicate', b)
  await refused('issueDuplicateCycle', a, 'duplicate', c)
  assert.equal((await saved(await task(), 'duplicate', c)).duplicateOfId, c)
  const target = await task({ parentId: a, blockedByIds: [a] })
  await refused('issueBlockCycle', a, 'blockedBy', target)
  assert.equal(close.mock.callCount(), 0)
  assert.equal((await saved(a, 'duplicate', target)).duplicateOfId, target)
  assert.equal((await persisted(a)).status, 'duplicate')
  await t.waitFor(async () => assert.equal((await pool.query('SELECT id FROM coding_review_sessions WHERE id=$1', [lease])).rowCount, 0), { timeout: 3000 })
  assert.deepEqual(close.mock.calls.map(call => call.arguments[1]), [[lease]])
  assert.equal((await saved(a, 'duplicate', target, { revision: 2, remove: true })).duplicateOfId, null)
  assert.equal((await persisted(a, 3)).status, 'todo')

  const legacy = randomUUID(), reverse = await task({ duplicateOfId: legacy })
  await task({ duplicateOfId: reverse }, { id: legacy })
  assert.equal((await saved(legacy, 'duplicate', reverse, { remove: true })).duplicateOfId, null)
})

test('a member can relate tasks without invitations, but both ends require current steering rights', isolated, async t => {
  const { pool, member: actor, task, saved, refused, persisted } = await relations(t)
  const a = await task(), b = await task()
  assert.deepEqual((await saved(a, 'related', b, { actor })).relatedIds, [b])
  assert.deepEqual((await persisted(b, 2, actor)).metadata.relatedIds, [a])
  await refused('issueOutdated', a, 'related', b, { actor })
  assert.deepEqual((await saved(a, 'related', b, { actor, revision: 2 })).relatedIds, [b])
  assert.deepEqual((await persisted(b, 3, actor)).metadata.relatedIds, [a])
  await pool.query(`UPDATE resource_access_policies SET visibility='private' WHERE kind='task' AND id=ANY($1::uuid[])`, [[a, b]])
  await pool.query(`INSERT INTO resource_access_grants ("resourceKind","resourceId","subjectKind","subjectId",capabilities)
    SELECT 'task',id,'account',$2,ARRAY['canReadContent','canSteer'] FROM issues WHERE id=ANY($1::uuid[])`, [[a, b], actor])
  for (const id of [a, b]) {
    await pool.query(`UPDATE resource_access_grants SET capabilities=ARRAY['canReadContent']
      WHERE "resourceKind"='task' AND "resourceId"=$1 AND "subjectId"=$2`, [id, actor])
    await refused('issueNotFound', a, 'related', b, { actor, revision: 3 })
    await refused('issueNotFound', a, 'related', b, { actor, revision: 3, remove: true })
    await pool.query(`UPDATE resource_access_grants SET capabilities=ARRAY['canReadContent','canSteer']
      WHERE "resourceKind"='task' AND "resourceId"=$1 AND "subjectId"=$2`, [id, actor])
  }
  assert.deepEqual((await saved(a, 'related', b, { actor, revision: 3, remove: true })).relatedIds, [])
})

// Entry lookup hides deleted targets. Deleting after lookup reaches the locked recheck.
for (const change of ['target deletion', 'membership suspension despite task invitations'] as const) {
  test(`relation edit rechecks ${change} after entry lookup`, isolated, async t => {
    const { withDatabaseClient } = await import('./db')
    const { pool, workspaceId, owner, member, task, edit, snapshot } = await relations(t)
    const a = await task(), b = await task()
    const deleting = change === 'target deletion'
    const gate = await pool.connect()
    let pending: ReturnType<typeof edit> | undefined
    try {
      if (!deleting) await pool.query(`INSERT INTO issue_members ("issueId","userId","memberId")
        SELECT id,"userId",$2 FROM issues WHERE id=ANY($1::uuid[])`, [[a, b], member])
      await gate.query('BEGIN')
      const { rows: [{ pid }] } = deleting
        ? await gate.query('SELECT pg_backend_pid() pid, pg_advisory_xact_lock(hashtextextended($1,0))', [owner])
        : await gate.query('SELECT pg_backend_pid() pid FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2 FOR UPDATE', [workspaceId, member])
      pending = edit(a, 'related', b, { actor: member })
      await t.waitFor(async () => {
        const waiting = await pool.query('SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))', [pid])
        assert.ok(waiting.rowCount, 'the edit must pass entry lookup and reach the held lock')
      }, { timeout: 3000 })
      if (deleting) await gate.query(`UPDATE issues SET content=jsonb_set(content,'{attrs,mikka,deletedAt}',to_jsonb($2::text)), revision=revision+1 WHERE id=$1`, [b, new Date().toISOString()])
      else await gate.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspaceId, member])
      // Include the competing change in the snapshot before the edit can resume.
      const before = await withDatabaseClient(gate, snapshot)
      await gate.query('COMMIT')
      assert.equal((await pending).error, deleting ? 'issueTargetUnavailable' : 'issueNotFound')
      assert.deepEqual(await snapshot(), before)
    } finally {
      await gate.query('ROLLBACK')
      gate.release()
      if (pending) await Promise.allSettled([pending])
    }
  })
}

// A graph read may inspect every owner issue, but it must not lock unrelated
// rows. Keep the existing owner graph lock so concurrent, disjoint edits cannot
// independently pass a cycle check against an obsolete graph.
test('relation edits lock only their pair while preserving concurrent graph cycle checks', isolated, async t => {
  const { eq, inArray, sql } = await import('drizzle-orm')
  const { db, pool, withDatabaseClient } = await import('./db')
  const { issues, issueVersions, users } = await import('./db/schema')
  const { actAs } = await import('./acting-user')
  const { updateIssueRelation } = await import('../app/actions/issue-operations')
  const owner = `relation-locks-${randomUUID()}`
  const [a, b, c, d, unrelated] = Array.from({ length: 5 }, () => randomUUID())
  const ids = [a, b, c, d, unrelated]
  const doc = (metadata: object = {}) => ({ type: 'doc', content: [], attrs: { mikka: metadata } })
  await db.execute(sql`insert into "user" (id,name,email,"emailVerified","createdAt","updatedAt") values (${owner},'Relation Locks',${owner + '@example.test'},false,now(),now())`)
  const workspaceId = await seedFixtureWorkspace(pool, owner)
  try {
    await db.insert(issues).values(ids.map(id => ({ id, userId: owner, workspaceId, title: 'relation lock fixture', status: 'todo', priority: 'normal', content: doc() })))

    await t.test('an unrelated write lock does not block an edge edit or its full graph read', async () => {
      const blocker = await pool.connect()
      const writer = await pool.connect()
      try {
        await blocker.query('BEGIN')
        await blocker.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [unrelated])
        await writer.query("SET lock_timeout='1s'")
        // This used to time out on the full-owner FOR UPDATE scan. A parent
        // edit also exercises the now nonlocking transitive graph read.
        const result = await withDatabaseClient(writer, () => actAs(owner, () => updateIssueRelation({ id: a, revision: 1, targetId: b, kind: 'parent' })))
        assert.ok('issue' in result, JSON.stringify(result))
        assert.equal(result.issue.id, a)
        assert.equal((result.issue.content.attrs as { mikka: { parentId: string } }).mikka.parentId, b)
        assert.equal((await blocker.query('SELECT id FROM issues WHERE id=$1', [unrelated])).rowCount, 1)
      } finally {
        await blocker.query('ROLLBACK')
        await writer.query('RESET lock_timeout')
        blocker.release(); writer.release()
      }
    })

    for (const [kind, field, cycleError] of [
      ['parent', 'parentId', 'issueParentCycle'],
      ['duplicate', 'duplicateOfId', 'issueDuplicateCycle'],
      ['blockedBy', 'blockedByIds', 'issueBlockCycle'],
    ] as const) {
      await t.test(`${kind}: concurrent disjoint edges cannot jointly close a transitive cycle`, async () => {
        // Existing A -> B and C -> D; B -> C plus D -> A would close a loop.
        // The two edits touch disjoint row pairs, so row locks alone cannot
        // serialize their graph observations.
        for (const id of [a, b, c, d]) {
          const target = id === a ? b : id === c ? d : null
          await db.update(issues).set({ content: doc({ [field]: field === 'blockedByIds' ? target ? [target] : [] : target }), revision: sql`${issues.revision} + 1`, status: 'todo' }).where(eq(issues.id, id))
        }
        const revisions = new Map((await db.select({ id: issues.id, revision: issues.revision }).from(issues).where(inArray(issues.id, [b, d]))).map(row => [row.id, row.revision]))
        const gate = await pool.connect(), left = await pool.connect(), right = await pool.connect()
        let edits: ReturnType<typeof updateIssueRelation>[] = []
        try {
          await gate.query('BEGIN')
          await gate.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [owner])
          await left.query("SET lock_timeout='5s'")
          await right.query("SET lock_timeout='5s'")
          const leftPid = (await left.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
          const rightPid = (await right.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
          edits = [
            withDatabaseClient(left, () => actAs(owner, () => updateIssueRelation({ id: b, revision: revisions.get(b)!, targetId: c, kind }))),
            withDatabaseClient(right, () => actAs(owner, () => updateIssueRelation({ id: d, revision: revisions.get(d)!, targetId: a, kind }))),
          ]
          const deadline = Date.now() + 3000
          let waiting = 0
          while (Date.now() < deadline) {
            waiting = Number((await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid=ANY($1::int[]) AND wait_event='advisory'`, [[leftPid, rightPid]])).rows[0].n)
            if (waiting === 2) break
            await new Promise(resolve => setTimeout(resolve, 20))
          }
          assert.equal(waiting, 2, 'both graph edits must serialize on the existing owner advisory lock')
          await gate.query('ROLLBACK')
          const results = await Promise.all(edits)
          assert.equal(results.filter(result => 'issue' in result).length, 1, JSON.stringify(results))
          assert.equal(results.filter(result => 'error' in result && result.error === cycleError).length, 1, JSON.stringify(results))
        } finally {
          await gate.query('ROLLBACK')
          await Promise.allSettled(edits)
          await left.query('RESET lock_timeout'); await right.query('RESET lock_timeout')
          gate.release(); left.release(); right.release()
        }
      })
    }
  } finally {
    await db.delete(issueVersions).where(inArray(issueVersions.issueId, ids))
    await db.delete(issues).where(inArray(issues.id, ids))
    await db.delete(users).where(eq(users.id, owner))
  }
})

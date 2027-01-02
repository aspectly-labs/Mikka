import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mock, test } from 'node:test'
import { drizzle } from 'drizzle-orm/pg-proxy'
import { sql } from 'drizzle-orm'
import { actingContext } from '@/lib/activity-actor'
import { GitHubAccessError } from '../github/user-access-error'

const owner = 'projection-version-owner'
const botId = '70000000-0000-4000-8000-000000000001'
const workspaceId = '70000000-0000-4000-8000-000000000002'
const otherWorkspaceId = '70000000-0000-4000-8000-000000000003'
const homeThreadId = '70000000-0000-4000-8000-000000000004'
const attempt2Id = '70000000-0000-4000-8000-000000000005'
const botRead = 'select "workspaceId" from "bots" where ("bots"."id" = $1 and "bots"."ownerId" = $2) limit $3'
const prefixHash = 'a'.repeat(32)
const storedHash = 'b'.repeat(32)
const createdAt = '2026-11-08T00:00:00.000Z'
const foreman = { stage: 'approval', visited: ['clarify', 'approval'], status: 'passed', outcome: 'answer', createdAt, finishedAt: createdAt }
const messages = [
  { id: 'row-1', position: 1, message: { role: 'user', content: 'First question' }, createdAt, attemptId: null },
  { id: 'row-2', position: 2, message: { role: 'assistant', content: '', mikkaStopped: true, mikkaStreamId: 'stopped:0' }, createdAt, attemptId: null },
  { id: 'row-3', position: 3, message: { role: 'user', content: 'Next question' }, createdAt, attemptId: attempt2Id },
  { id: 'row-4', position: 4, message: { role: 'assistant', content: 'Latest reply', mikkaStreamId: 'latest:0' }, createdAt, attemptId: attempt2Id },
]
const reads: string[] = []
const workspaceReads: string[] = []
let membershipActive = true

// PostgreSQL's pre-projection aggregates are opaque fixtures. The real store
// builds/executes its Drizzle reads and makes the version/continuation decision;
// this adapter neither implements nor imports the new projection hash.
const database = drizzle(async (query, params) => {
  reads.push(query)
  if (query === botRead) {
    assert.deepEqual(params, [botId, owner, 1])
    return { rows: [[workspaceId]] }
  }
  if (query.includes('"chat_messages"')) {
    const after = query.match(/"coordinator_messages"\."position" > \$(\d+)/)
    const rows = messages.filter(row => !after || row.position > Number(params[Number(after[1]) - 1])).toReversed()
    // Native state, session, fold, compact rows, latest/prior/custom digests, failure, inbox, latest turn, and homeThreadId.
    return { rows: [[false, null, null, null, null, null, null, null, rows, storedHash, after ? storedHash : null, null, null, [], foreman, homeThreadId]] }
  }
  if (query.includes('"latest"')) {
    return { rows: [[false, null, null, null, null, null, null, 4, storedHash, 'assistant', 'latest:0', createdAt, foreman, [], homeThreadId]] }
  }
  throw new Error('unexpected_projection_version_query')
})

const unused = () => { throw new Error('unexpected_projection_version_dependency') }
mock.module('@/lib/db', { namedExports: { db: database, pool: { query: unused, connect: unused } } })
// Keep the real chatReader and tenant check; this transport models only this
// owner's active Personal Workspace, alongside the existing opaque chat rows.
const expectedMembershipSql = "select \"mikka_workspaces\".\"id\", \"mikka_workspaces\".\"kind\", \"mikka_workspaces\".\"twoFactorRequiredAt\" as \"mfa\", \"mikka_organization_workspaces\".\"organizationId\" as \"org\" from \"mikka_workspaces\" inner join \"mikka_workspace_members\" on \"mikka_workspace_members\".\"workspaceId\" = \"mikka_workspaces\".\"id\" left join \"mikka_organization_workspaces\" on \"mikka_organization_workspaces\".\"workspaceId\" = \"mikka_workspaces\".\"id\" where (\"mikka_workspace_members\".\"userId\"=$1 and \"mikka_workspace_members\".\"status\"='active' and \"mikka_workspaces\".\"id\"=$2 and (\"mikka_workspaces\".\"kind\"='team' or (\"mikka_workspaces\".\"kind\"='personal' and \"mikka_workspaces\".\"userId\"=\"mikka_workspace_members\".\"userId\"))) order by \"mikka_workspaces\".\"createdAt\" asc"
const workspaceDatabase = drizzle(async (query, params) => {
  let actualSql = query
  workspaceReads.push(query)
  // This is the real Drizzle transport SQL: only fixed aliases are expanded,
  // then every base table, column, JOIN and owner/tenant predicate is checked.
  for (const [table, name] of [['mikka_workspaces', 'w'], ['mikka_workspace_members', 'm'], ['mikka_organization_workspaces', 'o']]) {
    actualSql = actualSql.replaceAll('"' + table + '" "' + name + '"', '"' + table + '"')
      .replaceAll('"' + name + '".', '"' + table + '".')
  }
  assert.equal(actualSql, expectedMembershipSql)
  assert.deepEqual(params, [owner, workspaceId])
  return { rows: membershipActive ? [[workspaceId, 'team']] : [] }
})
mock.module('@/lib/workspace-db', { namedExports: { workspaceDb: workspaceDatabase, workspacePool: { query: unused, connect: unused } } })
for (const [path, exports] of [
  ['@/lib/agent-runs', { visibleRuns: unused }],
  ['@/lib/run-bot-name', { threadNamePrompt: sql`''` }],
  ['@/lib/issues-for-user', { issuesForUser: unused }],
  ['@/lib/issue-visibility', { issueVisibility: unused }],
  ['@/lib/github/user-access', { GitHubAccessError, githubRepositoryReadCredential: unused }],
  ['@/lib/task-identifier-server', { taskIdentifiers: unused, syncWorkspaceTaskPrefix: unused, taskIdentifierNamespaceInUse: unused }],
  ['@/lib/artifacts/store', { artifactSummaries: async () => ({}) }],
  ['@/lib/preferences', { readPreferences: unused, readCoordinatorPromptPreferences: unused }],
  ['./triage-batch', { TRIAGE_RETRY_COOLDOWN_MS: 60_000, triageDecisionReceipt: unused }],
  ['../live/chats', { botChatChanged: unused }],
] as const) mock.module(path, { namedExports: exports })

const store = await import('./store')

test('unchanged rows invalidate the pre-projection chat version while current reads remain stable', async () => {
  // Persisted clients used this exact v0 protocol before a projection version
  // existed; do not derive the expected current hash in this test.
  const legacyVersion = createHash('sha256').update(`200|${storedHash}||`).digest('hex').slice(0, 32)
  const current = await store.chatVersionState(owner, 200, botId)
  assert.notEqual(current.version, legacyVersion, 'an old known version must trigger a body read')
  const joinedTurnsVersion = createHash('sha256').update(`coordinator-chat:3|200|${storedHash}||`).digest('hex').slice(0, 32)
  assert.notEqual(current.version, joinedTurnsVersion, 'a client that cached joined Eve turns must read the corrected body')
  const preFactoryFlowVersion = createHash('sha256').update(`coordinator-chat:5|200|${storedHash}||`).digest('hex').slice(0, 32)
  assert.notEqual(current.version, preFactoryFlowVersion, 'a client cached before factoryFlow must resnapshot once')
  assert.equal(current.homeThreadId, homeThreadId)
  assert.deepEqual(current.factoryFlow, { stage: 'completed', stages: ['triage', 'handoff', 'completed'], completion: 'answered', workStatus: 'done' })
  assert.equal((await store.chatVersionState(owner, 200, botId)).version, current.version)
})

test('a legacy prefix rebuilds the cached stopped reply', async () => {
  const repaired = await store.chatUpdate(owner, botId, { after: 3, cursor: 4, prefix: prefixHash })
  assert.equal('after' in repaired, false, 'a v0 proof must not retain the old projected prefix')
  assert.equal(repaired.homeThreadId, homeThreadId)
  const stopped = repaired.items.find(item => item.position === 2)
  assert.equal(stopped?.streamId, 'stopped:0')
  assert.equal(stopped?.stopped, true)
  assert.equal(repaired.items.find(item => item.position === 3)?.attemptId, attempt2Id)
  assert.equal(repaired.items.find(item => item.position === 4)?.attemptId, attempt2Id)
})

test('a current prefix still reads only the tail', async () => {
  const full = await store.chatView(owner, 200, botId)
  const before = reads.length
  const update = await store.chatUpdate(owner, botId, full.continuation)
  assert.ok('after' in update)
  assert.equal(update.after, full.continuation!.after)
  assert.equal(update.homeThreadId, homeThreadId)
  assert.deepEqual(update.items.map(item => item.position), [4])
  assert.equal(update.items[0]?.attemptId, attempt2Id)
  assert.deepEqual(update.factoryFlow, full.factoryFlow)
  const snapshots = reads.slice(before).filter(query => query.includes('"coordinator_messages"'))
  assert.equal(snapshots.length, 1, 'a tail validates and renews its proof in the transcript statement')
  assert.match(snapshots[0], /"coordinator_messages"\."position" > \$\d+/)
  assert.match(snapshots[0], /"coordinator_messages"\."position" <= \$\d+/)
  assert.equal(snapshots[0].match(/md5\("version_messages"\."message"::text\)/g)?.length, 2, 'both proofs use hashes, never raw tool payloads')
})

test('a continuation binds the replay boundary and cursor even when the stored digest is unchanged', async () => {
  const { continuation } = await store.chatView(owner, 200, botId)
  assert.ok(continuation)
  for (const changed of [{ ...continuation, after: 2 }, { ...continuation, cursor: 3 }]) {
    const update = await store.chatUpdate(owner, botId, changed)
    assert.ok(!('after' in update))
    assert.deepEqual(update.items.map(item => item.position), [1, 2, 3, 4])
  }
})

test('revoking membership rejects fresh chat body and version reads before projection', async () => {
  await store.chatView(owner, 200, botId)
  const before = reads.length
  const beforeWorkspace = workspaceReads.length
  membershipActive = false
  try {
    await assert.rejects(store.chatView(owner, 200, botId), { name: 'ActionFailureError', code: 'workspaceAccessDenied' })
    await assert.rejects(store.chatVersionState(owner, 200, botId), { name: 'ActionFailureError', code: 'workspaceAccessDenied' })
    assert.deepEqual(reads.slice(before), [botRead, botRead], 'no chat body, prefix or version aggregate is read after revocation')
    assert.equal(workspaceReads.length - beforeWorkspace, 2, 'each operation checks current membership')
  } finally {
    membershipActive = true
  }
})

test('a token pinned to another workspace cannot read this Bot chat projection', async () => {
  const before = reads.length
  const beforeWorkspace = workspaceReads.length
  await actingContext.run({ userId: owner, tokenWorkspaceId: otherWorkspaceId }, async () => {
    await assert.rejects(store.chatView(owner, 200, botId), { name: 'ActionFailureError', code: 'workspaceAccessDenied' })
    await assert.rejects(store.chatVersionState(owner, 200, botId), { name: 'ActionFailureError', code: 'workspaceAccessDenied' })
  })
  assert.deepEqual(reads.slice(before), [botRead, botRead])
  assert.equal(workspaceReads.length, beforeWorkspace, 'a mismatched token scope cannot fall back to ordinary membership')
})

import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import test, { mock, type TestContext } from 'node:test'
import { Pool } from 'pg'
import { factoryEventId } from '../../factory/event-id'
import { observePoolCommits } from '../../db/commit-effects'
import { z } from 'zod'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { WorkspaceReviewError, type DiffFilePatch, type TaskReviewRef } from '@mikka/protocol/coding-workspace-review'
import { orderMigrations } from '../../../scripts/migration-order.mjs'
import { disposableDatabase, E2E_DB_RULE } from '../../../tests/helpers/e2e-target.mjs'
import { addFactoryPublicationEvidence, addFactoryVisualEvidence } from '../../../tests/helpers/factory-visual-evidence'
import { createTestDatabase, dropTestDatabase } from '../../../tests/support/drop-test-database'
import { startGitHubAccessHttp } from '../../../tests/fakes/github-access-http.mjs'
import type { FactoryTask } from '../../factory/store'
import type { ReviewActor } from '../diff/authority'
import type { TaskReviewHttpInput } from './http'

const url = process.env.E2E_DATABASE_URL
if (url) assert.ok(disposableDatabase(process.env, url), E2E_DB_RULE)
else if (process.env.REQUIRE_DB === '1') assert.fail('REQUIRE_DB=1 needs an isolated E2E_DATABASE_URL')
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const code = (expected: string) => (error: unknown) =>
  (error instanceof CodingWorkspaceError || error instanceof WorkspaceReviewError) && error.code === expected
const fullName = 'mikka-fixtures/task-review-merge', repositoryKey = 'v2/github.com/' + fullName
const remote = `https://github.com/${fullName}.git`, repositoryId = '61393725', apiPath = '/repos/' + fullName
const number = 7, pullUrl = `https://github.com/${fullName}/pull/${number}`
const baseSha = 'a'.repeat(40), headSha = 'b'.repeat(40), mergeSha = 'c'.repeat(40), otherHeadSha = 'd'.repeat(40)
type Projection = { state: string; reviewRef?: TaskReviewRef; pullRef?: unknown; mergeId?: string; merged?: boolean; reviewedHeadMerged?: boolean;
  expectedHeadSha?: string; actualHeadSha?: string | null; mergeCommitSha?: string | null; pullRequestUrl?: string;
  checksFingerprint?: string; failing?: number; error?: string; reason?: string }
type MergeRow = { id: string; taskId: string; candidateId: string; eventId: string; sha: string; status: string;
  headSha: string | null; mergeCommitSha: string | null; code: string | null }

/** All database migrations, human authority, frozen source, Factory store,
 * approval evidence/gates and merge receipts are real. Three completed Run
 * records model execution and independent review evidence; they are fixtures,
 * not claimed CLI executions. Only upstream GitHub credentials and HTTP are
 * controlled; no fake Factory store, approval gate or merge success is used. */
test('Task review merge uses the real Factory receipt and exact source on PostgreSQL 17', { skip: !url, timeout: 240_000 }, async t => {
  const admin = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 5000 })
  const database = 'task_review_merge_' + randomUUID().replaceAll('-', '') + '_e2e'
  const version = Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num)
  assert.ok(version >= 170000 && version < 180000, 'Task review merge acceptance requires PostgreSQL 17')
  await createTestDatabase(admin, database, 'template0')
  const target = new URL(url!); target.pathname = '/' + database
  const pool = new Pool({ connectionString: target.toString(), max: 16, connectionTimeoutMillis: 5000 })
  // Match the HTTP route's request-scoped pool: real Factory writes publish after COMMIT.
  observePoolCommits(pool)
  const environment = { MIKKA_DATABASE_URL: target.toString(), DATABASE_URL: target.toString(), ORVILO_DATABASE_URL: target.toString(),
    E2E_DATABASE_URL: target.toString(), BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    BETTER_AUTH_URL: 'http://127.0.0.1:3199', WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'),
    GITHUB_CLIENT_ID: 'fixture-client', GITHUB_CLIENT_SECRET: 'fixture-client-secret', GITHUB_APP_ID: '4840908' }
  const previous = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]))
  Object.assign(process.env, environment)
  let appPool: Pool | undefined, workspacePool: Pool | undefined
  const tokens = new Map<string, { token: string; githubAccountId: string; expiresAt: Date }>()
  const deniedCredentials = new Set<string>(), credentialReads: string[] = []
  const realFetch = globalThis.fetch
  const githubHttp = await startGitHubAccessHttp({
    getRepositories: req => [...tokens.values()].some(value => `Bearer ${value.token}` === req.headers.authorization)
      ? [{ id: repositoryId, full_name: fullName, private: true }] : [],
    getUser: req => {
      const entry = [...tokens.entries()].find(([, value]) => `Bearer ${value.token}` === req.headers.authorization)
      if (!entry) return null
      const [userId, credential] = entry
      credentialReads.push(userId)
      if (deniedCredentials.has(userId)) return null
      return { id: credential.githubAccountId, login: 'merge-fixture' }
    },
  })
  const routedAuth = githubHttp.routeFetch(realFetch)
  try {
    const migrations = new URL('../../../drizzle/', import.meta.url)
    for (const name of orderMigrations((await readdir(migrations)).filter(name => name.endsWith('.sql'))))
      await pool.query(await readFile(new URL(name, migrations), 'utf8'))
    const next = await import('@/lib/server-runtime/server')
    mock.module('@/lib/server-runtime/server', { namedExports: { ...next, after() {} } })
    mock.module('@/lib/server-runtime/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({
      get: () => undefined, getAll: () => [], has: () => false, set() {}, delete() {},
    }) } })
    mock.module('@/lib/intl/i18n-server', { namedExports: { getLocale: async () => 'en',
      getTranslations: async () => Object.assign((key: string) => key, { has: () => true }) } })
    const { saveGitHubConnection } = await import('../../github/connection')
    const { factoryHumanStore } = await import('../../factory/server')
    const { freezeWorkerDefinition } = await import('../../agent-kit/worker')
    const { freezeExecutionIdentity } = await import('../../execution-identity')
    const { approvalEvidence } = await import('../../factory/evidence')
    const { ensureReviewScope } = await import('../diff/service')
    const { withReviewTransaction } = await import('../diff/authority')
    const { retainDiffSnapshot, manifestRevision } = await import('../diff/store')
    const { buildGitHubManifest } = await import('../diff/github-manifest')
    const { buildGitHubFilePatch } = await import('../diff/github-patch')
    const { gitBlobHash } = await import('../diff/patch')
    const { secretMaskerFor } = await import('../../secrets/runtime')
    const { mergeTaskReview, taskReviewMergeRequest } = await import('./merge')
    const { readTaskReviewSummary } = await import('./read')
    const { githubDiffProvider } = await import('../diff/github')
    const { TaskReviewDenied } = await import('./http')
    const { POST: mergeHttp } = await import('../../../app/api/tasks/[taskId]/review/merge/route')
    const { createRequestScope, runRequestScope } = await import('../../../apps/api/src/context')
    const postMerge = async (taskId: string, body: unknown) => {
      const response = await fetch(`/api/tasks/${taskId}/review/merge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: response.status, body: await response.json() as Projection & { binding?: unknown } }
    }
    appPool = (await import('../../db')).pool; workspacePool = (await import('../../workspace-db')).workspacePool
    type MergeInput = Extract<z.infer<typeof taskReviewMergeRequest>, { reviewRef: TaskReviewRef }>
    async function user() {
      const id = 'task-merge-' + randomUUID(), sessionId = randomUUID()
      await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now())',
        [id, id + '@example.invalid'])
      await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',
        [sessionId, randomUUID(), id])
      return { id, sessionId }
    }
    type User = Awaited<ReturnType<typeof user>>
    const actor = (person: User, workspaceId: string): ReviewActor => ({ userId: person.id, workspaceId,
      credential: { kind: 'session', id: person.sessionId } })
    async function fixture(context: TestContext) {
      const owner = await user(), member = await user(), workspaceId = randomUUID(), teamId = randomUUID()
      await pool.query('INSERT INTO mikka_workspaces(id,"userId",name) VALUES($1,$2,\'Task merge fixture\')', [workspaceId, owner.id])
      for (const person of [owner, member]) await pool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status)
        VALUES($1,$2,$2,$3,$4,'active')`, [workspaceId, person.id, person.id + '@example.invalid', person === owner ? 'admin' : 'member'])
      await pool.query('INSERT INTO mikka_teams(id,"workspaceId","userId",name,identifier) VALUES($1,$2,$3,\'Task merge fixture\',$4)',
        [teamId, workspaceId, owner.id, 'M' + randomUUID().replaceAll('-', '').slice(0, 7).toUpperCase()])
      await pool.query('INSERT INTO mikka_team_members("teamId","userId",role) VALUES($1,$2,\'owner\')', [teamId, owner.id])
      const who = actor(owner, workspaceId), viewer = actor(member, workspaceId), issueId = randomUUID(), taskId = randomUUID(),
        deviceId = randomUUID(), repoId = randomUUID(), agentId = randomUUID(), sourceEventId = randomUUID(),
        candidateId = randomUUID(), approvalId = randomUUID()
      await pool.query('INSERT INTO issues(id,"userId","workspaceId",title,content,status,priority,scope) VALUES($1,$2,$3,\'Task merge\',\'{"type":"doc","content":[]}\',\'review\',\'normal\',\'workspace\')', [issueId, owner.id, workspaceId])
      await pool.query('INSERT INTO mikka_team_issues("issueId","teamId","workspaceId","userId") VALUES($1,$2,$3,$4)', [issueId, teamId, workspaceId, owner.id])
      await pool.query('INSERT INTO devices(id,"ownerId",name,kind) VALUES($1,$2,\'Task merge fixture\',\'local\')', [deviceId, owner.id])
      await pool.query('INSERT INTO agents(id,"userId",name,harness,"deviceId") VALUES($1,$2,$3,\'codex\',$4)',
        [agentId, owner.id, 'Task merge ' + issueId, deviceId])
      await pool.query('INSERT INTO device_repos(id,"userId","deviceId","repoPath","remoteUrl") VALUES($1,$2,$3,$4,$5)',
        [repoId, owner.id, deviceId, repositoryKey, remote])
      async function completedRun(stage: string, sha = headSha) {
        const id = randomUUID(), sessionId = 'fixture-native-' + randomUUID()
        const definition = freezeWorkerDefinition({ harness: 'codex', instructions: '', prompt: 'Review the candidate.',
          parent: null, executionId: null, pinnedDeviceId: deviceId, readOnly: stage === 'review' })
        const executionIdentity = await freezeExecutionIdentity(pool, {
          userId: owner.id, botId: null, deviceId, agentDefinition: definition,
        }, pool, workspaceId)
        const report = stage === 'execute' ? { sourceCommit: baseSha, publish: { commit: sha, pushed: true },
          verify: { status: 'passed' }, summary: 'Completed repository candidate.' } : { summary: 'Independent ' + stage + ' passed.' }
        const { rows: [row] } = await pool.query<{ finishedAt: Date }>(`INSERT INTO agent_runs
          (id,"userId","issueId","agentId","deviceId","deviceRepoId",status,"sessionId","startedAt","finishedAt","stopReason",report,"agentDefinition")
          VALUES($1,$2,$3,$4,$5,$6,'succeeded',$7,clock_timestamp()-interval '1 minute',clock_timestamp()-interval '30 seconds','submitted',$8,$9)
          RETURNING "finishedAt"`, [id, owner.id, issueId, agentId, deviceId, repoId, sessionId, report,
          { ...definition, executionIdentity, repositoryAdmission: { workspaceId, remoteKey: repositoryKey } }])
        return { id, sessionId, recordedAt: new Date(row!.finishedAt.getTime() + 1000).toISOString() }
      }
      const producer = await completedRun('execute'), reviewer = await completedRun('review')
      // The handoff gate requires the producer's ready visual capture; these
      // merge fixtures exercise the claim/PUT path, not evidence collection.
      await addFactoryVisualEvidence(pool, producer.id)
      const tx = await pool.connect()
      try {
        await tx.query('BEGIN')
        await tx.query('INSERT INTO coordinator_events(id,"userId","issueId",kind,"dedupeKey",payload) VALUES($1::uuid,$2,$3,\'user_message\',$1::text,$4)',
          [sourceEventId, owner.id, issueId, { text: 'Review and merge the exact candidate.' }])
        await tx.query(`INSERT INTO factory_tasks(id,"userId","issueId","sourceEventId",route,stage,status,revision,"attemptId",reason,"scopeVersion")
          VALUES($1,$2,$3,$4,$5,'approval','waiting',7,$6,'Awaiting owner acceptance',1)`,
        [taskId, owner.id, issueId, sourceEventId, { issueId, eventId: randomUUID(), sourceEventId,
          rationale: 'Fixture existing repository flow', missingInformation: [], missingPermissions: [], needsSpec: false }, approvalId])
        await tx.query(`INSERT INTO factory_candidates(id,"taskId",sha,repository,environment,scope,"runId",kind)
          VALUES($1,$2,$3,$4,'preview','Task merge fixture',$5,'repository')`, [candidateId, taskId, headSha, fullName, producer.id])
        for (const [position, stage, run] of [[1, 'execute', producer], [2, 'review', reviewer]] as const) {
          const evidence = { artifact: 'run-report:' + run.id, kind: 'report', runId: run.id, sessionId: run.sessionId,
            candidateId, sha: headSha, environment: 'preview', recordedAt: run.recordedAt }
          await tx.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"candidateId","runId","sessionId",reason,evidence,output,"finishedAt")
            VALUES($1,$2,$3,1,$4,'passed',$5,$6,$7,'Completed independent fixture',$8,$9,now())`,
          [randomUUID(), taskId, stage, position, candidateId, run.id, run.sessionId, JSON.stringify([evidence]), { requestEpoch: sourceEventId }])
        }
        await tx.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"candidateId",reason,output)
          VALUES($1,$2,'approval',1,3,'waiting',$3,'Awaiting owner acceptance',$4)`, [approvalId, taskId, candidateId, { requestEpoch: sourceEventId }])
        await tx.query('UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1', [taskId, candidateId])
        await tx.query('COMMIT')
      } catch (error) { await tx.query('ROLLBACK'); throw error } finally { tx.release() }
      await pool.query(`INSERT INTO run_publications("runId","userId","issueId","remoteUrl","remoteKey",branch,status,"pullRequest")
        VALUES($1,$2,$3,$4,$5,'mikka/original-task','published',$6)`, [producer.id, owner.id, issueId, remote, repositoryKey, { url: pullUrl }])
      // Same handoff gate as production: the producer declares the reviewed
      // capture as public evidence before the owner can accept the merge.
      const publication = await addFactoryPublicationEvidence(pool, taskId, { url: pullUrl })
      assert.ok(publication)
      const publicationEventId = factoryEventId('pr-visual-evidence', producer.id)
      const proof = await pool.connect()
      try {
        await proof.query('BEGIN')
        const task = await factoryHumanStore.lockTask(proof, owner.id, taskId)
        assert.equal((await approvalEvidence(proof, task)).evidence.length, 2, 'real independent artifacts satisfy the production approval evidence reader')
        await proof.query('ROLLBACK')
      } catch (error) { await proof.query('ROLLBACK'); throw error } finally { proof.release() }
      const token = { token: 'fixture-merge-' + randomUUID(), githubAccountId: String(1_000_000 + tokens.size),
        expiresAt: new Date(Date.now() + 3_600_000) }
      tokens.set(owner.id, token)
      await saveGitHubConnection(owner.id, { githubAccountId: token.githubAccountId, githubLogin: 'merge-fixture' },
        { access_token: token.token, expires_in: 3600 })
      const deps = { database: pool, membership: pool }, scope = await ensureReviewScope(deps, who, producer.id, repoId)
      const before = Buffer.from('before\nstable\n'), after = Buffer.from('after\nstable\n'), nativePatch = '@@ -1,2 +1,2 @@\n-before\n+after\n stable\n'
      const tree = (bytes: Buffer) => new Map([['alpha.txt', { sha: gitBlobHash(bytes, headSha), mode: '100644', size: bytes.length }]])
      const files = buildGitHubManifest({ repoId, repositoryId, baseSha, headSha, before: tree(before), after: tree(after), nativeFiles: [{
        path: 'alpha.txt', previousPath: null, status: 'modified', sha: gitBlobHash(after, headSha), additions: 1, deletions: 1, patchSha256: digest(nativePatch), page: 1,
      }] })
      const sourceAccess = { kind: 'github' as const, repositoryId, pullRequestNumber: number, pullRequestBaseSha: baseSha, manifestComplete: true as const }
      const revision = manifestRevision('pull_request', baseSha, headSha, null, files, sourceAccess)
      const mask = await secretMaskerFor({ workspaceId, ownerId: owner.id }), patches = new Map<string, DiffFilePatch>()
      patches.set('alpha.txt', buildGitHubFilePatch({ snapshotId: randomUUID(), sourceVersion: revision.version,
        file: files[0]!, before, after, nativePatch }, mask))
      const snapshot = await withReviewTransaction(pool, pool, who, producer.id, repoId, (client, fresh) => retainDiffSnapshot(client, fresh, {
        revision, files, patches, sourceAccess, pullRequest: { number, url: pullUrl, baseSha, headSha, state: 'open' },
        factory: { taskId, candidateId, producerRunId: producer.id, sha: headSha },
      }, mask))
      const binding = { taskId, issueId, candidateId, attemptId: approvalId, revision: 7 }
      const state = { head: headSha, base: baseSha, merged: false, mergeCommit: null as string | null,
        check: 'passed' as 'passed' | 'failed' | 'pending', checkLog: 'The selected commit was checked.',
        putMode: 'success' as 'success' | 'timeout' | 'http503' | 'forbidden', putReached: false,
        beforePut: undefined as (() => Promise<void>) | undefined, onPull: undefined as (() => Promise<void>) | undefined,
        onChecks: undefined as (() => Promise<void>) | undefined }
      const calls: { method: string; path: string; body?: Record<string, unknown> }[] = []
      context.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const target = new URL(String(input)), method = init.method ?? 'GET'
        if (target.origin === 'https://api.github.com' && method === 'GET' && (target.pathname === '/user' || target.pathname.startsWith('/user/'))) {
          return routedAuth(input, init)
        }
        assert.equal(target.origin, 'https://api.github.com'); assert.equal(init.redirect, 'error')
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + token.token)
        const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
        calls.push({ method, path: target.pathname, body })
        if (method === 'GET' && target.pathname === apiPath) return Response.json({ id: repositoryId, full_name: fullName, private: true,
          permissions: { pull: true, push: true }, allow_merge_commit: false, allow_squash_merge: true, allow_rebase_merge: false })
        if (method === 'POST' && target.pathname === '/graphql') {
          assert.match(String(body?.query), /query WorkspaceReviewSummary/)
          assert.deepEqual(body?.variables, { owner: fullName.split('/')[0], name: fullName.split('/')[1], number })
          return Response.json({ data: { repository: { pullRequest: {
            number, headRefOid: state.head, baseRefOid: state.base, state: state.merged ? 'MERGED' : 'OPEN', reviewDecision: null,
            repository: { fullDatabaseId: repositoryId, nameWithOwner: fullName }, changedFiles: 1, additions: 1, deletions: 1,
            isDraft: false, mergeable: 'MERGEABLE', commits: { nodes: [{ commit: { oid: state.head, statusCheckRollup: null } }] },
          } } } })
        }
        if (method === 'GET' && target.pathname === `${apiPath}/pulls/${number}`) {
          await state.onPull?.()
          return Response.json({ number, html_url: pullUrl, state: state.merged ? 'closed' : 'open', merged: state.merged,
            changed_files: 1, base: { sha: state.base, repo: { id: repositoryId, full_name: fullName } }, head: { sha: state.head },
            mergeable_state: 'clean', merge_commit_sha: state.mergeCommit })
        }
        const commit = `${apiPath}/commits/${headSha}`
        if (method === 'GET' && target.pathname === commit + '/check-suites') {
          await state.onChecks?.()
          return Response.json({ total_count: 1 })
        }
        if (method === 'GET' && target.pathname === commit + '/check-runs') return Response.json({ total_count: 1, check_runs: [{
          id: '9007199254741001', head_sha: headSha, name: 'Build exact candidate', status: state.check === 'pending' ? 'in_progress' : 'completed',
          conclusion: state.check === 'pending' ? null : state.check === 'passed' ? 'success' : 'failure',
          completed_at: state.check === 'pending' ? null : '2026-11-08T10:00:00Z', output: { title: 'Build result', summary: state.checkLog, text: null },
        }] })
        if (method === 'GET' && target.pathname === commit + '/status') return Response.json({ sha: headSha, total_count: 0,
          repository: { id: repositoryId, full_name: fullName }, statuses: [] })
        if (method === 'PUT' && target.pathname === `${apiPath}/pulls/${number}/merge`) {
          state.putReached = true; await state.beforePut?.()
          assert.deepEqual(body, { sha: headSha, merge_method: 'squash' })
          if (state.putMode === 'timeout') throw new DOMException('Fixture lost the native merge response', 'TimeoutError')
          if (state.putMode === 'http503') return Response.json({ message: 'Fixture provider unavailable' }, { status: 503 })
          if (state.putMode === 'forbidden') return Response.json({ message: 'Fixture permission refused' }, { status: 403 })
          state.merged = true; state.mergeCommit = mergeSha
          return Response.json({ merged: true, sha: mergeSha })
        }
        throw new Error(`Unexpected fixture GitHub operation ${method} ${target.pathname}`)
      })
      const input = (change: Partial<MergeInput> = {}): MergeInput => ({ reviewRef: { snapshotId: snapshot.id, sourceVersion: snapshot.revision.version },
        binding, expectedHeadSha: headSha, idempotencyKey: randomUUID(), confirmFailedChecks: false, ...change })
      const nativeInput = () => ({ pullRef: { runId: producer.id, repoId, repositoryId, number, baseSha, producerRunId: producer.id },
        binding, expectedHeadSha: headSha, idempotencyKey: randomUUID(), confirmFailedChecks: false as const })
      const summary = async () => {
        const request = new Request(`http://127.0.0.1:3199/api/tasks/${issueId}/review/summary`)
        const result = await readTaskReviewSummary({ request, deps: { ...deps, external: githubDiffProvider(pool, who.userId, request.signal) },
          actor: who, taskId: issueId, input: {} })
        assert.ok(result.context)
        return withReviewTransaction(pool, pool, who, result.context.scope.identity.runId, result.context.scope.identity.repoId,
          async (client, fresh) => (await result.render(client, fresh)).body as {
            reviewRef: unknown; mergeTarget: unknown; permissions: { canMerge: boolean }; pr: { headSha?: string } | null
            nativeMergeTarget: { pullRef: unknown; binding: unknown; expectedHeadSha: string } | null
          })
      }
      const merge = async (value: Record<string, unknown>, person = who) => {
        const request: TaskReviewHttpInput = { request: new Request(`http://127.0.0.1:3199/api/tasks/${issueId}/review/merge`, { method: 'POST' }),
          deps, actor: person, taskId: issueId, input: value }
        const result = await mergeTaskReview(request)
        assert.ok(result.context)
        const rendered = await withReviewTransaction(pool, pool, person, result.context.scope.identity.runId, result.context.scope.identity.repoId,
          (client, fresh) => result.render(client, fresh))
        return { status: rendered.status ?? result.status ?? 200, body: rendered.body as Projection }
      }
      async function eventsSincePublication() {
        const { rows } = await pool.query('SELECT * FROM factory_events WHERE "taskId"=$1 ORDER BY "eventId"', [taskId])
        assert.deepEqual(rows.find(row => row.eventId === publicationEventId)?.result, publication,
          'claim and replay must preserve the original publication evidence')
        return rows.filter(row => row.eventId !== publicationEventId)
      }
      const rows = async () => ({
        merges: (await pool.query<MergeRow>('SELECT * FROM factory_merges WHERE "taskId"=$1 ORDER BY "createdAt",id', [taskId])).rows,
        receipts: (await pool.query<{ requestId: string; response: { eventId: string } }>(
          'SELECT "requestId",response FROM coding_workspace_review_receipts WHERE "boardId"=$1 AND action=\'task_merge\' ORDER BY "requestId"', [scope.boardId])).rows,
        task: (await pool.query<FactoryTask>('SELECT * FROM factory_tasks WHERE id=$1', [taskId])).rows[0]!,
        attempts: (await pool.query('SELECT * FROM factory_attempts WHERE "taskId"=$1 ORDER BY position', [taskId])).rows,
        events: await eventsSincePublication(),
      })
      const puts = () => calls.filter(call => call.method === 'PUT')
      async function replaceCandidate() {
        const run = await completedRun('execute', otherHeadSha), nextCandidate = randomUUID(), attemptId = randomUUID()
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          await client.query(`INSERT INTO factory_candidates(id,"taskId",sha,repository,environment,scope,"runId",kind)
            VALUES($1,$2,$3,$4,'preview','Later candidate fixture',$5,'repository')`, [nextCandidate, taskId, otherHeadSha, fullName, run.id])
          await client.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"candidateId",reason)
            SELECT $1::uuid,$2::uuid,'approval',coalesce(max(ordinal) FILTER (WHERE stage='approval'),0)+1,max(position)+1,'waiting',$3::uuid,'Later candidate'
            FROM factory_attempts WHERE "taskId"=$2::uuid`, [attemptId, taskId, nextCandidate])
          await client.query('UPDATE factory_tasks SET "candidateId"=$2,"attemptId"=$3,revision=revision+1,stage=\'approval\',status=\'waiting\' WHERE id=$1',
            [taskId, nextCandidate, attemptId])
          await client.query('COMMIT')
        } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
        return { candidateId: nextCandidate, runId: run.id, attemptId }
      }
      return { owner, member, workspaceId, who, viewer, issueId, taskId, candidateId, approvalId, runId: producer.id,
        repoId, scope, snapshot, binding, state, calls, puts, input, nativeInput, summary, merge, rows, replaceCandidate }
    }
    type Fixture = Awaited<ReturnType<typeof fixture>>
    async function clientHttp(context: TestContext, f: Fixture) {
      const { rows: [session] } = await pool.query<{ token: string }>('SELECT token FROM "session" WHERE id=$1', [f.owner.sessionId])
      assert.ok(session)
      const wire: { body: unknown; status: number }[] = [], errors: unknown[] = []
      const server = createServer(async (incoming, outgoing) => {
        try {
          assert.equal(incoming.url, `/api/tasks/${f.issueId}/review/merge`)
          const chunks: Buffer[] = []
          for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
          const body = Buffer.concat(chunks).toString(), headers = new Headers()
          for (const [key, value] of Object.entries(incoming.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(',') : value)
          const request = new Request('http://127.0.0.1:3199' + incoming.url, { method: 'POST', headers, body })
          const response = await runRequestScope(createRequestScope(request), () => mergeHttp(request,
            { params: Promise.resolve({ taskId: f.issueId }) }))
          wire.push({ body: JSON.parse(body), status: response.status })
          assert.equal(response.headers.get('cache-control'), 'private, no-store')
          outgoing.writeHead(response.status, Object.fromEntries(response.headers))
          outgoing.end(await response.text())
        } catch (error) { errors.push(error); outgoing.writeHead(500); outgoing.end() }
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      context.after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); assert.deepEqual(errors, []) })
      const address = server.address(); assert.ok(address && typeof address !== 'string')
      const providerFetch = globalThis.fetch
      context.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init: RequestInit = {}) => {
        if (!String(input).startsWith('/')) return providerFetch(input, init)
        const headers = new Headers(init.headers)
        headers.set('authorization', 'Bearer ' + session.token); headers.set('x-mikka-workspace-id', f.workspaceId)
        return realFetch(new URL(String(input), 'http://127.0.0.1:' + address.port), { ...init, headers })
      })
      return wire
    }
    async function unclaimed(f: Fixture) {
      const saved = await f.rows()
      assert.equal(saved.merges.length, 0); assert.equal(saved.receipts.length, 0); assert.equal(saved.events.length, 0)
      assert.equal(saved.task.stage, 'approval'); assert.equal(saved.task.status, 'waiting'); assert.equal(f.puts().length, 0)
    }
    async function merged(f: Fixture, result: Awaited<ReturnType<Fixture['merge']>>,
      reference: { reviewRef?: TaskReviewRef; pullRef?: unknown } = { reviewRef: f.input().reviewRef }) {
      assert.equal(result.status, 200); assert.equal(result.body.state, 'merged')
      assert.equal(result.body.merged, true); assert.equal(result.body.reviewedHeadMerged, true)
      assert.equal(result.body.expectedHeadSha, headSha); assert.equal(result.body.actualHeadSha, headSha)
      assert.equal(result.body.mergeCommitSha, mergeSha); assert.equal(result.body.pullRequestUrl, pullUrl)
      assert.deepEqual(result.body.reviewRef, reference.reviewRef)
      assert.deepEqual(result.body.pullRef, reference.pullRef)
      const saved = await f.rows()
      assert.equal(saved.merges.length, 1); assert.equal(saved.merges[0]!.id, result.body.mergeId)
      assert.equal(saved.merges[0]!.status, 'merged'); assert.equal(saved.merges[0]!.sha, headSha)
      assert.equal(saved.task.stage, 'publish'); assert.equal(saved.task.status, 'passed')
      assert.equal(saved.attempts.find(attempt => attempt.id === f.approvalId)!.status, 'passed')
      assert.equal(saved.attempts.at(-1)!.stage, 'publish'); assert.equal(saved.attempts.at(-1)!.status, 'passed')
      assert.equal(saved.events.length, 3, 'the real Factory store finished approval, advanced and finished publication')
    }

    // Each case calls the production facade and renders under a fresh real
    // authority transaction. No database service is replaced with a stub.
    await t.test('legacy merge requests keep the durable fingerprints produced before the native contract expansion', () => {
      // Frozen from main 98e611724e23809be399493b8f7c270d2ed1c2b0; includes
      // both the outer request and Factory binding's original parse order.
      const ids = Array.from({ length: 5 }, (_, i) => `20000000-0000-4000-8000-00000000000${i + 1}`)
      const input = { idempotencyKey: 'original-merge-intent', expectedHeadSha: 'b'.repeat(40), confirmFailedChecks: false,
        binding: { candidateId: ids[4], revision: 7, attemptId: ids[3], issueId: ids[2], taskId: ids[1] },
        reviewRef: { sourceVersion: 'a'.repeat(64), snapshotId: ids[0] } }
      assert.equal(digest(JSON.stringify(taskReviewMergeRequest.parse(input))), '2179d3dd6065daf31262c12278602e8db972f788671e26d2e157a42c0c24fb1c')
      assert.equal(digest(JSON.stringify(taskReviewMergeRequest.parse({ ...input, confirmFailedChecks: true,
        confirmedChecksFingerprint: 'c'.repeat(64) }))), 'e10eb6820659329f58cce1289cad7a73670edfd13c30602c45b8e6e392af5806')
    })

    await t.test('the exact Factory claim and Task receipt commit before the only PUT; real approval and publish gates complete', async t => {
      const f = await fixture(t), input = f.input()
      let observed = false
      f.state.beforePut = async () => {
        // A separate connection can see these rows only after claim COMMIT.
        const saved = await f.rows()
        assert.equal(saved.merges.length, 1); assert.equal(saved.receipts.length, 1)
        assert.equal(saved.merges[0]!.status, 'merging'); assert.equal(saved.merges[0]!.sha, headSha)
        assert.equal(saved.merges[0]!.candidateId, f.candidateId)
        assert.equal(saved.receipts[0]!.requestId, saved.merges[0]!.eventId)
        assert.equal(saved.receipts[0]!.response.eventId, saved.merges[0]!.eventId)
        assert.equal(saved.task.stage, 'approval'); assert.equal(saved.task.status, 'waiting')
        assert.equal(saved.events.length, 0); observed = true
      }
      const result = await f.merge(input)
      assert.equal(observed, true); await merged(f, result); assert.equal(f.puts().length, 1)
      assert.equal((await f.merge(input)).body.mergeId, result.body.mergeId)
      const alias = await f.merge({ ...input, idempotencyKey: randomUUID() })
      assert.equal(alias.body.mergeId, result.body.mergeId); assert.equal(alias.body.reviewedHeadMerged, true)
      assert.equal(f.puts().length, 1); assert.equal((await f.rows()).receipts.length, 2)
    })

    await t.test('a native PR intent merges the approved current commit without a retained snapshot and replays the same receipt', async t => {
      const f = await fixture(t), input = f.nativeInput()
      await pool.query('DELETE FROM coding_workspace_snapshots WHERE "boardId"=$1', [f.scope.boardId])
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM coding_workspace_snapshots WHERE "boardId"=$1', [f.scope.boardId])).rows[0].count, 0)
      const result = await f.merge(input)
      await merged(f, result, { pullRef: input.pullRef })
      assert.equal(f.puts().length, 1)
      assert.deepEqual((await f.merge(input)).body, result.body)
      assert.equal(f.puts().length, 1)
    })

    await t.test('the real live summary supplies the native merge target from the host publication with no archive', async t => {
      const f = await fixture(t)
      await pool.query('DELETE FROM coding_workspace_snapshots WHERE "boardId"=$1', [f.scope.boardId])
      const summary = await f.summary(), input = f.nativeInput()
      assert.deepEqual(summary.nativeMergeTarget, { pullRef: input.pullRef, binding: input.binding, expectedHeadSha: input.expectedHeadSha })
      assert.equal(summary.reviewRef, null); assert.equal(summary.mergeTarget, null)
      assert.equal(summary.permissions.canMerge, false)
      assert.equal(summary.pr?.headSha, headSha)
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM coding_workspace_snapshots WHERE "boardId"=$1', [f.scope.boardId])).rows[0].count, 0)
      const result = await f.merge({ ...summary.nativeMergeTarget, idempotencyKey: input.idempotencyKey, confirmFailedChecks: false })
      await merged(f, result, { pullRef: input.pullRef }); assert.equal(f.puts().length, 1)
    })

    await t.test('the authenticated HTTP route accepts a full native intent and refuses the old boolean request', async t => {
      const f = await fixture(t), wire = await clientHttp(t, f)
      await pool.query('DELETE FROM coding_workspace_snapshots WHERE "boardId"=$1', [f.scope.boardId])
      assert.equal((await postMerge(f.issueId, { confirmFailedChecks: false })).status, 400)
      await unclaimed(f)
      const summary = await f.summary(); assert.ok(summary.nativeMergeTarget)
      const intent = { ...summary.nativeMergeTarget, idempotencyKey: randomUUID(), confirmFailedChecks: false as const }
      const result = await postMerge(f.issueId, intent)
      assert.equal(result.status, 200); assert.equal(result.body.state, 'merged')
      await merged(f, result, { pullRef: intent.pullRef })
      assert.deepEqual(await postMerge(f.issueId, intent), result)
      assert.deepEqual(wire.map(value => value.status), [400, 200, 200])
      assert.deepEqual(wire[1]!.body, intent); assert.deepEqual(wire[2]!.body, intent)
      assert.equal(f.puts().length, 1); assert.equal((await f.rows()).receipts.length, 1)
    })

    await t.test('retrying a pending HTTP receipt with the same intent never calls PUT twice', async t => {
      const f = await fixture(t), intent = f.nativeInput(), wire = await clientHttp(t, f)
      f.state.putMode = 'timeout'
      const pending = await postMerge(f.issueId, intent)
      assert.equal(pending.status, 202); assert.equal(pending.body.state, 'pending')
      assert.equal(pending.body.reviewedHeadMerged, false)
      f.state.merged = true; f.state.head = otherHeadSha; f.state.mergeCommit = mergeSha
      assert.deepEqual(await postMerge(f.issueId, intent), pending, 'an active claim remains pending before the existing readback interval')
      // Use the established stale-claim fixture boundary, without waiting or changing the production interval.
      await pool.query('UPDATE factory_merges SET "createdAt"=now()-interval \'61 seconds\' WHERE id=$1', [pending.body.mergeId])
      const completed = await postMerge(f.issueId, intent)
      assert.equal(completed.status, 409); assert.equal(completed.body.state, 'merged_elsewhere')
      assert.equal(completed.body.mergeId, pending.body.mergeId)
      assert.equal(completed.body.reviewedHeadMerged, false); assert.equal(completed.body.actualHeadSha, otherHeadSha)
      assert.deepEqual(wire.map(value => value.status), [202, 202, 409]); assert.equal(f.puts().length, 1)
      assert.equal((await f.rows()).receipts.length, 1)
    })

    await t.test('the HTTP route preserves live check gates and accepts only an explicit fingerprint-bound confirmation', async t => {
      const f = await fixture(t), intent = f.nativeInput(); await clientHttp(t, f)
      f.state.check = 'pending'
      const pending = await postMerge(f.issueId, intent)
      assert.equal(pending.status, 409); assert.equal(pending.body.state, 'checks_pending'); await unclaimed(f)
      f.state.check = 'failed'
      const challenge = await postMerge(f.issueId, intent)
      assert.equal(challenge.status, 409); assert.equal(challenge.body.state, 'needs_confirm')
      assert.deepEqual(challenge.body.binding, intent.binding); assert.deepEqual(challenge.body.pullRef, intent.pullRef)
      await unclaimed(f)
      f.state.check = 'passed'
      const changed = await postMerge(f.issueId, { ...intent, idempotencyKey: randomUUID(), confirmFailedChecks: true,
        confirmedChecksFingerprint: challenge.body.checksFingerprint })
      assert.equal(changed.status, 409); assert.equal(changed.body.state, 'checks_changed'); await unclaimed(f)
      f.state.check = 'failed'
      const confirmed = await postMerge(f.issueId, { ...intent, idempotencyKey: randomUUID(), confirmFailedChecks: true,
        confirmedChecksFingerprint: challenge.body.checksFingerprint })
      assert.equal(confirmed.status, 200); assert.equal(confirmed.body.state, 'merged'); assert.equal(f.puts().length, 1)
    })

    await t.test('the HTTP route preserves the real forbidden receipt and refuses a stale HEAD before any native write', async t => {
      const f = await fixture(t), intent = f.nativeInput(); await clientHttp(t, f)
      f.state.head = otherHeadSha
      assert.equal((await postMerge(f.issueId, intent)).status, 409)
      await unclaimed(f)
      f.state.head = headSha; f.state.putMode = 'forbidden'
      const denied = await postMerge(f.issueId, intent)
      assert.equal(denied.status, 403); assert.equal(denied.body.reason, 'github_permission')
      assert.equal(denied.body.state, 'rejected'); assert.equal(denied.body.reviewedHeadMerged, false)
      assert.equal(denied.body.mergeId, (await f.rows()).merges[0]!.id); assert.equal(f.puts().length, 1)
    })

    await t.test('native locators cannot substitute another Task, repository, publication, producer or candidate', async t => {
      const f = await fixture(t), input = f.nativeInput()
      for (const field of ['runId', 'repoId'] as const)
        await assert.rejects(() => f.merge({ ...input, pullRef: { ...input.pullRef, [field]: randomUUID() } }), code('workspace_not_found'))
      for (const pullRef of [{ ...input.pullRef, number: number + 1 }, { ...input.pullRef, producerRunId: randomUUID() }])
        await assert.rejects(() => f.merge({ ...input, pullRef }), code('workspace_snapshot_outdated'))
      for (const binding of [{ ...input.binding, issueId: randomUUID() }, { ...input.binding, candidateId: randomUUID() },
        { ...input.binding, taskId: randomUUID() }, { ...input.binding, candidateId: null }])
        await assert.rejects(() => f.merge({ ...input, binding }), code('workspace_snapshot_outdated'))
      assert.equal(f.calls.length, 0, 'unassociated locators are refused before native GitHub reads')
      await assert.rejects(() => f.merge({ ...input, pullRef: { ...input.pullRef, repositoryId: '999' } }), code('workspace_review_github_forbidden'))
      assert.ok(f.calls.every(call => call.method === 'GET' && call.path === apiPath))
      await assert.rejects(() => f.merge({ ...input, reviewRef: f.input().reviewRef }), z.ZodError)
      await assert.rejects(() => f.merge({ ...input, pullRef: { ...input.pullRef, baseSha: 'main' } }), z.ZodError)
      await unclaimed(f)
    })

    await t.test('an existing native source in another tenant is not a Task merge capability', async t => {
      const f = await fixture(t), foreign = await fixture(t)
      await assert.rejects(() => f.merge({ ...f.nativeInput(), pullRef: foreign.nativeInput().pullRef }), code('workspace_not_found'))
      assert.equal(f.calls.length, 0); assert.equal(foreign.calls.length, 0)
      await unclaimed(f); await unclaimed(foreign)
    })

    await t.test('a native publication changed during upstream checks cannot return a confirmation challenge', async t => {
      const f = await fixture(t); f.state.check = 'failed'
      f.state.onChecks = async () => {
        await pool.query('UPDATE run_publications SET "pullRequest"=$2 WHERE "runId"=$1', [f.runId, { url: pullUrl.replace('/7', '/8') }])
      }
      await assert.rejects(() => f.merge(f.nativeInput()), code('workspace_snapshot_outdated'))
      await unclaimed(f)
    })

    await t.test('membership revocation during native checks prevents a claim and PUT', async t => {
      const f = await fixture(t)
      f.state.onChecks = async () => {
        await pool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [f.workspaceId, f.owner.id])
      }
      await assert.rejects(() => f.merge(f.nativeInput()), code('workspace_not_found'))
      await unclaimed(f)
    })

    for (const field of ['head', 'base'] as const) await t.test(`native ${field} movement before claim refuses the frozen intent`, async t => {
      const f = await fixture(t), input = f.nativeInput()
      f.state[field] = otherHeadSha
      await assert.rejects(() => f.merge(input), code('workspace_snapshot_outdated'))
      await unclaimed(f)
    })

    await t.test('native base movement after the durable claim refuses the PUT and retains the failed receipt', async t => {
      const f = await fixture(t), input = f.nativeInput()
      f.state.onPull = async () => { if ((await f.rows()).merges.length) f.state.base = otherHeadSha }
      const result = await f.merge(input)
      assert.equal(result.status, 409); assert.equal(result.body.state, 'rejected')
      assert.equal(result.body.reviewedHeadMerged, false); assert.equal(f.puts().length, 0)
      assert.deepEqual(result.body.pullRef, input.pullRef)
      const saved = await f.rows()
      assert.equal(saved.merges.length, 1); assert.equal(saved.merges[0].status, 'failed')
      assert.equal(saved.task.stage, 'approval'); assert.equal(saved.events.length, 0)
    })

    await t.test('native failed-check confirmation remains bound to the same live intent and exact check evidence', async t => {
      const f = await fixture(t), input = f.nativeInput(); f.state.check = 'failed'
      const needs = await f.merge(input)
      assert.equal(needs.status, 409); assert.equal(needs.body.state, 'needs_confirm')
      assert.deepEqual(needs.body.pullRef, input.pullRef); assert.equal(needs.body.reviewRef, undefined)
      await assert.rejects(() => f.merge({ ...input, confirmFailedChecks: true }), z.ZodError)
      f.state.check = 'pending'
      assert.equal((await f.merge({ ...input, confirmFailedChecks: true, confirmedChecksFingerprint: needs.body.checksFingerprint })).body.state, 'checks_pending')
      await unclaimed(f)
      f.state.check = 'failed'
      const result = await f.merge({ ...input, idempotencyKey: randomUUID(), confirmFailedChecks: true, confirmedChecksFingerprint: needs.body.checksFingerprint })
      await merged(f, result, { pullRef: input.pullRef }); assert.equal(f.puts().length, 1)
    })

    await t.test('native completed receipts survive candidate replacement and credential revocation, without accepting a changed intent', async t => {
      const f = await fixture(t), input = f.nativeInput(), first = await f.merge(input)
      await merged(f, first, { pullRef: input.pullRef })
      const replacement = await f.replaceCandidate(), calls = f.calls.length, credentials = credentialReads.length
      f.state.head = otherHeadSha; deniedCredentials.add(f.owner.id)
      assert.deepEqual((await f.merge(input)).body, first.body)
      assert.equal((await f.rows()).task.candidateId, replacement.candidateId)
      assert.equal(f.calls.length, calls); assert.equal(credentialReads.length, credentials); assert.equal(f.puts().length, 1)
      await assert.rejects(() => f.merge({ ...input, pullRef: { ...input.pullRef, baseSha: otherHeadSha } }), code('workspace_review_conflict'))
      await assert.rejects(() => f.merge(f.input({ idempotencyKey: input.idempotencyKey })), code('workspace_review_conflict'))
      assert.equal(f.puts().length, 1)
    })

    await t.test('only the owner human session may merge, regardless of Task visibility or a valid owner PAT', async t => {
      const f = await fixture(t), input = f.input(), patId = randomUUID()
      await pool.query(`INSERT INTO personal_access_tokens(id,"userId","workspaceId",name,"tokenHash",hint,"expiresAt")
        VALUES($1,$2,$3,'Task merge PAT',$4,'test',now()+interval '1 hour')`, [patId, f.owner.id, f.workspaceId, digest(randomUUID())])
      for (const person of [f.viewer, { ...f.who, credential: { kind: 'pat' as const, id: patId } }])
        for (const intent of [input, f.nativeInput()])
          await assert.rejects(() => f.merge(intent, person), error => error instanceof TaskReviewDenied && error.reason === 'not_owner_merge')
      await pool.query('UPDATE "session" SET "expiresAt"=now()-interval \'1 second\' WHERE id=$1', [f.owner.sessionId])
      await assert.rejects(() => f.merge(input), code('workspace_not_found'))
      await assert.rejects(() => f.merge(f.nativeInput()), code('workspace_not_found'))
      await unclaimed(f); assert.equal(f.calls.length, 0); assert.ok(!credentialReads.includes(f.owner.id))
    })

    await t.test('snapshot, source version, candidate and expected HEAD must all match the selected immutable review', async t => {
      const f = await fixture(t), input = f.input(), { reviewRef: _reference, ...missing } = input
      await assert.rejects(() => f.merge(missing), z.ZodError)
      await assert.rejects(() => f.merge({ ...input, reviewRef: { ...input.reviewRef, snapshotId: randomUUID() } }), code('workspace_not_found'))
      await assert.rejects(() => f.merge({ ...input, reviewRef: { ...input.reviewRef, sourceVersion: '0'.repeat(64) } }), code('workspace_snapshot_outdated'))
      await assert.rejects(() => f.merge({ ...input, expectedHeadSha: otherHeadSha }), code('workspace_snapshot_outdated'))
      for (const field of ['taskId', 'issueId', 'candidateId'] as const)
        await assert.rejects(() => f.merge({ ...input, binding: { ...input.binding, [field]: randomUUID() } }), code('workspace_snapshot_outdated'))
      for (const binding of [{ ...input.binding, revision: input.binding.revision + 1 }, { ...input.binding, attemptId: randomUUID() }])
        await assert.rejects(() => f.merge({ ...input, binding }), code('workspace_review_conflict'))
      await unclaimed(f)
    })

    await t.test('failed checks require the exact observed fingerprint and cannot be confirmed with a bare boolean', async t => {
      const f = await fixture(t), input = f.input(); f.state.check = 'failed'
      const needs = await f.merge(input)
      assert.equal(needs.status, 409); assert.equal(needs.body.state, 'needs_confirm'); assert.equal(needs.body.error, 'needs_confirm')
      assert.equal(needs.body.failing, 1); assert.match(needs.body.checksFingerprint!, /^[a-f0-9]{64}$/)
      await unclaimed(f)
      await assert.rejects(() => f.merge({ ...input, confirmFailedChecks: true }), z.ZodError)
      const wrong = await f.merge({ ...input, confirmFailedChecks: true, confirmedChecksFingerprint: '0'.repeat(64) })
      assert.equal(wrong.body.state, 'needs_confirm'); assert.equal(wrong.body.checksFingerprint, needs.body.checksFingerprint)
      await unclaimed(f)
      const confirmed = await f.merge({ ...input, idempotencyKey: randomUUID(), confirmFailedChecks: true,
        confirmedChecksFingerprint: needs.body.checksFingerprint })
      await merged(f, confirmed); assert.equal(f.puts().length, 1)
    })

    await t.test('a correct failed-check confirmation cannot approve a replacement Factory candidate', async t => {
      const f = await fixture(t), input = f.input(); f.state.check = 'failed'
      const needs = await f.merge(input), replacement = await f.replaceCandidate()
      assert.notEqual(replacement.candidateId, f.candidateId)
      await assert.rejects(() => f.merge({ ...input, idempotencyKey: randomUUID(), confirmFailedChecks: true,
        confirmedChecksFingerprint: needs.body.checksFingerprint }), code('workspace_review_conflict'))
      await unclaimed(f)
      assert.equal((await f.rows()).task.candidateId, replacement.candidateId)
    })

    await t.test('new check evidence after claim invalidates an earlier confirmation before any PUT', async t => {
      const f = await fixture(t), input = f.input(); f.state.check = 'failed'
      const needs = await f.merge(input)
      f.state.onChecks = async () => {
        if ((await f.rows()).merges.length) f.state.checkLog = 'A different failure discovered after confirmation.'
      }
      const changed = await f.merge({ ...input, idempotencyKey: randomUUID(), confirmFailedChecks: true,
        confirmedChecksFingerprint: needs.body.checksFingerprint })
      assert.equal(changed.status, 409); assert.equal(changed.body.state, 'needs_confirm')
      assert.notEqual(changed.body.checksFingerprint, needs.body.checksFingerprint)
      const saved = await f.rows()
      assert.equal(saved.merges.length, 1); assert.equal(saved.merges[0]!.status, 'failed')
      assert.equal(saved.merges[0]!.code, 'githubMergeBlocked'); assert.equal(saved.receipts.length, 1)
      assert.equal(saved.task.stage, 'approval'); assert.equal(saved.task.status, 'waiting')
      assert.equal(saved.events.length, 0); assert.equal(f.puts().length, 0)
    })

    await t.test('pending checks are refused even when the caller supplies a confirmation fingerprint', async t => {
      const f = await fixture(t); f.state.check = 'pending'
      for (const input of [f.input(), f.input({ confirmFailedChecks: true, confirmedChecksFingerprint: '0'.repeat(64) })]) {
        const pending = await f.merge(input)
        assert.equal(pending.status, 409); assert.equal(pending.body.state, 'checks_pending')
        assert.equal(pending.body.error, 'workspace_review_unavailable')
      }
      await unclaimed(f)
    })

    await t.test('a deferred claim COMMIT failure leaves no merge, request receipt or PUT and the same request can retry', async t => {
      const f = await fixture(t), input = f.input(), name = 'task_merge_fault_' + randomUUID().replaceAll('-', '')
      await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW."boardId"='${f.scope.boardId}' AND NEW.action='task_merge' THEN
          RAISE EXCEPTION 'task_merge_claim_fixture' USING ERRCODE='P0001';
        END IF; RETURN NEW; END $$`)
      await pool.query(`CREATE CONSTRAINT TRIGGER ${name} AFTER INSERT ON coding_workspace_review_receipts
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${name}()`)
      try {
        await assert.rejects(() => f.merge(input), error => error !== null && typeof error === 'object'
          && 'code' in error && error.code === 'P0001' && 'message' in error && error.message === 'task_merge_claim_fixture')
        await unclaimed(f)
      } finally {
        await pool.query(`DROP TRIGGER ${name} ON coding_workspace_review_receipts`)
        await pool.query(`DROP FUNCTION ${name}()`)
      }
      await merged(f, await f.merge(input)); assert.equal(f.puts().length, 1)
    })

    for (const mode of ['timeout', 'http503'] as const) for (const native of [false, true])
      await t.test(`${native ? 'native' : 'archived'} ${mode} after PUT stays unknown; explicit retries only read back until a positive merge receipt appears`, async t => {
        const f = await fixture(t), input = native ? f.nativeInput() : f.input(); f.state.putMode = mode
        const pending = await f.merge(input)
        assert.equal(pending.status, 202); assert.equal(pending.body.state, 'pending')
        assert.equal(pending.body.merged, false); assert.equal(pending.body.reviewedHeadMerged, false)
        assert.equal(f.puts().length, 1); assert.equal((await f.rows()).merges[0]!.status, 'merging')
        // Exercise the established stale-claim readback without adding a wait or polling loop.
        await pool.query('UPDATE factory_merges SET "createdAt"=now()-interval \'61 seconds\' WHERE id=$1', [pending.body.mergeId])
        const before = f.calls.length, negative = await f.merge(input)
        assert.equal(negative.status, 202); assert.equal(negative.body.mergeId, pending.body.mergeId)
        assert.equal(negative.body.state, 'pending'); assert.ok(f.calls.slice(before).every(call => call.method === 'GET'))
        const alias = await f.merge({ ...input, idempotencyKey: randomUUID() })
        assert.equal(alias.body.mergeId, pending.body.mergeId); assert.equal(alias.body.state, 'pending')
        assert.equal(f.puts().length, 1); assert.equal((await f.rows()).merges.length, 1)
        f.state.merged = true; f.state.mergeCommit = mergeSha
        const recovered = await f.merge(input)
        await merged(f, recovered, 'pullRef' in input ? { pullRef: input.pullRef } : { reviewRef: input.reviewRef })
        assert.equal(recovered.body.mergeId, pending.body.mergeId)
        assert.equal(f.puts().length, 1)
        assert.equal((await f.merge(input)).body.mergeId, recovered.body.mergeId)
        assert.equal(f.puts().length, 1)
      })

    await t.test('HEAD movement after the committed claim prevents a PUT and is recorded as a real refusal', async t => {
      const f = await fixture(t)
      f.state.onPull = async () => { if ((await f.rows()).merges.length) f.state.head = otherHeadSha }
      const result = await f.merge(f.input())
      assert.equal(result.status, 409); assert.equal(result.body.state, 'rejected')
      assert.equal(result.body.reviewedHeadMerged, false); assert.equal(result.body.error, 'githubMergeHeadMoved')
      assert.equal(f.puts().length, 0)
      const saved = await f.rows()
      assert.equal(saved.merges.length, 1); assert.equal(saved.merges[0]!.status, 'failed')
      assert.equal(saved.task.stage, 'approval'); assert.equal(saved.task.status, 'waiting'); assert.equal(saved.events.length, 0)
    })

    await t.test('an actual external merge of another HEAD is never reported as the reviewed HEAD having merged', async t => {
      const f = await fixture(t), input = f.input(); f.state.putMode = 'timeout'
      const before = (await f.rows()).task
      const pending = await f.merge(input)
      await pool.query('UPDATE factory_merges SET "createdAt"=now()-interval \'61 seconds\' WHERE id=$1', [pending.body.mergeId])
      f.state.merged = true; f.state.head = otherHeadSha; f.state.mergeCommit = 'e'.repeat(40)
      const elsewhere = await f.merge(input)
      assert.equal(elsewhere.status, 409); assert.equal(elsewhere.body.state, 'merged_elsewhere')
      assert.deepEqual((await f.rows()).task, before, 'an observed external merge does not advance the human approval')
      assert.equal(elsewhere.body.merged, true); assert.equal(elsewhere.body.reviewedHeadMerged, false)
      assert.equal(elsewhere.body.expectedHeadSha, headSha); assert.equal(elsewhere.body.actualHeadSha, otherHeadSha)
      assert.equal(elsewhere.body.mergeCommitSha, 'e'.repeat(40)); assert.equal(elsewhere.body.mergeId, pending.body.mergeId)
      assert.equal((await f.rows()).merges[0]!.headSha, otherHeadSha); assert.equal(f.puts().length, 1)
      const reads = f.calls.length
      assert.deepEqual((await f.merge(input)).body, elsewhere.body)
      assert.equal(f.calls.length, reads); assert.equal(f.puts().length, 1)
    })

    await t.test('an original merged receipt remains bound to its historical candidate after replacement and credential revocation', async t => {
      const f = await fixture(t), input = f.input(), first = await f.merge(input)
      await merged(f, first)
      const replacement = await f.replaceCandidate(), calls = f.calls.length, credentials = credentialReads.length
      f.state.head = otherHeadSha; deniedCredentials.add(f.owner.id)
      const historical = await f.merge(input)
      assert.equal(historical.status, 200); assert.deepEqual(historical.body, first.body)
      assert.equal((await f.rows()).task.candidateId, replacement.candidateId)
      assert.equal(f.calls.length, calls); assert.equal(credentialReads.length, credentials); assert.equal(f.puts().length, 1)
      await assert.rejects(() => f.merge({ ...input, confirmFailedChecks: true, confirmedChecksFingerprint: '0'.repeat(64) }),
        code('workspace_review_conflict'))
      assert.equal((await f.rows()).receipts.length, 1); assert.equal(f.puts().length, 1)
    })

    await t.test('native mutation permission refusal and its exact replay retain the same explicit permission error', async t => {
      const f = await fixture(t), input = f.input(); f.state.putMode = 'forbidden'
      const refused = await f.merge(input)
      assert.equal(refused.status, 403); assert.equal(refused.body.state, 'rejected')
      assert.equal(refused.body.error, 'github_permission'); assert.equal(refused.body.reason, 'github_permission')
      assert.equal(refused.body.merged, false); assert.equal(refused.body.reviewedHeadMerged, false)
      const calls = f.calls.length, again = await f.merge(input)
      assert.equal(again.status, 403); assert.deepEqual(again.body, refused.body)
      assert.equal(f.calls.length, calls); assert.equal(f.puts().length, 1)
      const saved = await f.rows()
      assert.equal(saved.merges[0]!.status, 'failed'); assert.equal(saved.merges[0]!.code, 'githubMergeForbidden')
      assert.equal(saved.task.stage, 'approval'); assert.equal(saved.task.status, 'waiting'); assert.equal(saved.events.length, 0)
    })
  } finally {
    mock.restoreAll()
    await githubHttp.close()
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
    await dropTestDatabase(admin, database, pool, appPool, workspacePool)
    await admin.end()
  }
})

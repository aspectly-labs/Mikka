import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Pool } from 'pg'
import { runAssignmentSchema } from '@mikka/protocol'
import { remoteKey } from '@mikka/protocol/repository'
import { CodingWorkspaceError, workspaceReadReceipt, type WorkspaceReadCommand } from '@mikka/protocol/coding-workspace'
import { checkpointReviewEvidence, WorkspaceReviewError, type DiffFileMetadata, type DiffSnapshot, type ReviewAnchor, type TaskReviewRef } from '@mikka/protocol/coding-workspace-review'
import { takeCheckpoint } from '../../../packages/daemon/src/agents/checkpoint'
import { readWorkspaceDiffReceipt } from '../../../packages/daemon/src/coding-workspace/diff'
import type { JournalEntry } from '../../../packages/daemon/src/runs/journal'
import { orderMigrations } from '../../../scripts/migration-order.mjs'
import { disposableDatabase, E2E_DB_RULE } from '../../../tests/helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from '../../../tests/support/drop-test-database'
import { startGitHubAccessHttp } from '../../../tests/fakes/github-access-http.mjs'
import type { ReviewActor } from '../diff/authority'
import type { ExternalDiffProvider } from '../diff/service'
import type { GitHubPullSummary, ObservedPullState } from '../diff/github-state'
import type { ReviewMutationReceipt } from '../diff/review'
import type { TaskReviewHttpInput, TaskReviewHttpResult } from './http'
import type { ReviewResources } from '../../code-review/contract'

const url = process.env.E2E_DATABASE_URL
if (url) assert.ok(disposableDatabase(process.env, url), E2E_DB_RULE)
else if (process.env.REQUIRE_DB === '1') assert.fail('REQUIRE_DB=1 needs an isolated E2E_DATABASE_URL')
const execute = promisify(execFile)
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const code = (expected: string) => (error: unknown) =>
  (error instanceof CodingWorkspaceError || error instanceof WorkspaceReviewError) && error.code === expected
const remote = 'https://github.com/mikka-fixtures/task-review.git'
const reference = (snapshot: DiffSnapshot): TaskReviewRef => ({ snapshotId: snapshot.id, sourceVersion: snapshot.revision.version })
function nativePull(snapshot: DiffSnapshot, override: Partial<GitHubPullSummary> = {}) {
  const number = override.number ?? snapshot.pullRequest!.number, head = override.headSha ?? snapshot.revision.headSha!
  return { number, headRefOid: head, baseRefOid: override.baseSha ?? snapshot.pullRequest!.baseSha,
    state: override.state === 'merged' ? 'MERGED' : override.state === 'closed' ? 'CLOSED' : 'OPEN',
    reviewDecision: override.state === 'changes_requested' ? 'CHANGES_REQUESTED' : override.state === 'open' ? null : 'APPROVED',
    repository: { fullDatabaseId: override.repositoryId ?? snapshot.sourceAccess!.repositoryId, nameWithOwner: 'mikka-fixtures/task-review' },
    changedFiles: override.files ?? 9, additions: override.additions ?? 42, deletions: override.deletions ?? 7,
    isDraft: override.draft ?? false, mergeable: 'MERGEABLE',
    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: {
      totalCount: 4, checkRunCount: 3, statusContextCount: 1,
      checkRunCountsByState: [{ state: 'SUCCESS', count: 2 }, { state: 'FAILURE', count: 1 }],
      statusContextCountsByState: [{ state: 'PENDING', count: 1 }],
    } } } }] } }
}

/** Real PG authority and immutable evidence; Git creates the full checkpoint
 * proofs. Only the Next request context is supplied. No provider or model runs. */
test('Task review reads preserve exact source, tenancy and accepted comments on PostgreSQL 17',
  { skip: !url, timeout: 240_000 }, async t => {
  const admin = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 5000 })
  const database = 'task_review_read_' + randomUUID().replaceAll('-', '') + '_e2e'
  const version = Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num)
  assert.ok(version >= 170000 && version < 180000, 'Task review acceptance requires PostgreSQL 17')
  await createTestDatabase(admin, database, 'template0')
  const target = new URL(url!); target.pathname = '/' + database
  const pool = new Pool({ connectionString: target.toString(), max: 8, connectionTimeoutMillis: 5000 })
  const directory = await mkdtemp(join(tmpdir(), 'mikka-task-review-db-'))
  const environment = { MIKKA_DATABASE_URL: target.toString(), DATABASE_URL: target.toString(), ORVILO_DATABASE_URL: target.toString(),
    E2E_DATABASE_URL: target.toString(), BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    BETTER_AUTH_URL: 'http://127.0.0.1:3199', WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'),
    GITHUB_CLIENT_ID: 'fixture-client', GITHUB_CLIENT_SECRET: 'fixture-client-secret', GITHUB_APP_ID: '4840908' }
  const previous = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]))
  Object.assign(process.env, environment)
  let appPool: Pool | undefined, workspacePool: Pool | undefined
  const tokens = new Map<string, { token: string; githubAccountId: string }>()
  const httpPulls = new Map<number, ReturnType<typeof nativePull>>()
  const nativeReads = new Map<string, unknown>()
  const summaryCalls: { number: number; userId: string }[] = []
  const deniedUsers = new Set<string>()
  let beforeSummary: ((number: number) => Promise<void>) | undefined, summaryStatus = 200
  const githubHttp = await startGitHubAccessHttp({
    getUser: request => {
      const entry = [...tokens.entries()].find(([, value]) => `Bearer ${value.token}` === request.headers.authorization)
      return entry && !deniedUsers.has(entry[0]) ? { id: entry[1].githubAccountId, login: 'read-fixture' } : null
    },
    getRepositories: request => [...tokens.values()].some(value => `Bearer ${value.token}` === request.headers.authorization)
      ? [{ id: '61393725', full_name: 'mikka-fixtures/task-review', private: true }] : [],
    onRequest: async (url, request, body) => {
      if (request.method === 'GET' && nativeReads.has(url.pathname)) return Response.json(nativeReads.get(url.pathname))
      if (request.method === 'GET' && /^\/repos\/mikka-fixtures\/task-review\/pulls\/\d+$/.test(url.pathname)) {
        const pull = httpPulls.get(Number(url.pathname.split('/').at(-1)))
        if (!pull) return Response.json({ message: 'Synthetic missing pull' }, { status: 404 })
        return Response.json({ number: pull.number, html_url: `https://github.com/mikka-fixtures/task-review/pull/${pull.number}`,
          state: pull.state === 'OPEN' ? 'open' : 'closed', merged: pull.state === 'MERGED', changed_files: pull.changedFiles,
          base: { sha: pull.baseRefOid, repo: { id: pull.repository.fullDatabaseId, full_name: pull.repository.nameWithOwner } },
          head: { sha: pull.headRefOid } })
      }
      if (url.pathname !== '/graphql') return
      const { query, variables } = JSON.parse(body) as { query: string; variables: { number: number } }
      assert.equal(request.method, 'POST'); assert.match(query, /^query\b/)
      const entry = [...tokens.entries()].find(([, value]) => `Bearer ${value.token}` === request.headers.authorization)
      assert.ok(entry)
      if (query.includes('WorkspaceReviewSummary')) {
        summaryCalls.push({ number: variables.number, userId: entry[0] })
        await beforeSummary?.(variables.number)
        if (summaryStatus !== 200) return Response.json({ message: 'Synthetic summary failure' }, { status: summaryStatus })
      }
      return Response.json({ data: { repository: { pullRequest: httpPulls.get(variables.number) ?? null } } })
    },
  })
  mock.method(globalThis, 'fetch', githubHttp.routeFetch(globalThis.fetch))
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
    const { resolveRunWorktree } = await import('../identity')
    const { resolveReviewScope, withReviewTransaction } = await import('../diff/authority')
    const { secretMaskerFor } = await import('../../secrets/runtime')
    const { prepareCheckpointReview, retainCheckpointReview } = await import('../diff/checkpoint')
    const { latestDiffSnapshot, manifestRevision, readDiffSnapshot, readStoredDiffFile, retainDiffSnapshot } = await import('../diff/store')
    const { diffFileVersion } = await import('../diff/patch')
    const { validateDiffReceipt } = await import('../diff/receipt')
    const { frozenReviewBatch } = await import('../diff/batch-store')
    const { currentTaskReview, selectedTaskReview } = await import('./context')
    const { taskCommentAnchor } = await import('./anchor')
    const { readTaskReview, readTaskReviewFile, readTaskReviewSummary, summarySnapshot, taskReviewSummary } = await import('./read')
    const { readTaskReviewResources } = await import('./resources')
    const { GET: readReviewHttp } = await import('../../../app/api/tasks/[taskId]/review/route')
    const { markTaskReviewFiles } = await import('./reviewed')
    const { retainTaskPullState } = await import('./pull-state')
    const { githubDiffProvider } = await import('../diff/github')
    const { hasCommitEffect } = await import('../../db/commit-effects')
    const { wakeTokens, wakeTransport } = await import('../../workflow-wake')
    const { taskReviewDiff, taskReviewFile } = await import('./projection')
    appPool = (await import('../../db')).pool; workspacePool = (await import('../../workspace-db')).workspacePool
    const deps = { database: pool, membership: pool }
    type Summary = Awaited<ReturnType<typeof taskReviewSummary>>
    type Page = { summary: Summary; diff: ReturnType<typeof taskReviewDiff> & { boardRevision: number | null } }
    type Mark = ReviewMutationReceipt & { reviewRef: TaskReviewRef }
    type File = { reviewRef: TaskReviewRef; file: ReturnType<typeof taskReviewFile>;
      comments: { id: string; path: string; line: number; side: 'old' | 'new'; body: string; author: string; sentAt: string }[];
      nextCommentsCursor?: string }
    const git = async (cwd: string, ...args: string[]) => (await execute('git', ['-C', cwd,
      '-c', 'user.name=Task review fixture', '-c', 'user.email=task-review@example.invalid',
      '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args])).stdout.trim()
    async function user() {
      const id = 'task-review-' + randomUUID(), sessionId = randomUUID()
      await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now())',
        [id, id + '@example.invalid'])
      await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',
        [sessionId, randomUUID(), id])
      return { id, sessionId }
    }
    type User = Awaited<ReturnType<typeof user>>
    const owner = await user(), member = await user(), outsider = await user()
    const { saveGitHubConnection } = await import('../../github/connection')
    for (const person of [owner, member]) {
      const credential = { token: 'fixture-read-' + randomUUID(), githubAccountId: String(5_000_000 + tokens.size) }
      tokens.set(person.id, credential)
      await saveGitHubConnection(person.id, { githubAccountId: credential.githubAccountId, githubLogin: 'read-fixture' },
        { access_token: credential.token, expires_in: 3600 })
    }
    async function workspace() {
      const id = randomUUID(), teamId = randomUUID()
      await pool.query('INSERT INTO mikka_workspaces(id,"userId",name) VALUES($1,$2,\'Task review fixture\')', [id, owner.id])
      for (const who of [owner, member])
        await pool.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status) VALUES($1,$2,$2,$3,$4,\'active\')',
          [id, who.id, who.id + '@example.invalid', who === owner ? 'admin' : 'member'])
      await pool.query('INSERT INTO mikka_teams(id,"workspaceId","userId",name,identifier) VALUES($1,$2,$3,\'Task review fixture\',$4)',
        [teamId, id, owner.id, 'T' + randomUUID().replaceAll('-', '').slice(0, 7).toUpperCase()])
      await pool.query('INSERT INTO mikka_team_members("teamId","userId",role) VALUES($1,$2,\'owner\')', [teamId, owner.id])
      return { id, teamId }
    }
    const actor = (who: User, workspaceId: string): ReviewActor => ({ userId: who.id, workspaceId,
      credential: { kind: 'session', id: who.sessionId } })
    async function fixture() {
      const where = await workspace(), runId = randomUUID(), repoId = randomUUID(), taskId = randomUUID(),
        deviceId = randomUUID(), tokenId = randomUUID(), agentId = randomUUID()
      const repository = join(directory, runId, 'repository'), worktree = join(directory, runId, 'checkout')
      await mkdir(repository, { recursive: true })
      await git(repository, 'init', '--initial-branch=main')
      await git(repository, 'config', 'core.autocrlf', 'false')
      await git(repository, 'remote', 'add', 'origin', remote)
      for (const path of ['alpha.txt', 'beta.txt', 'gamma.txt']) await writeFile(join(repository, path), 'before ' + path + '\nstable\n')
      await git(repository, 'add', '--all'); await git(repository, 'commit', '-qm', 'review base')
      await git(repository, 'worktree', 'add', '-q', '--detach', worktree, 'HEAD')
      const baseSha = await git(worktree, 'rev-parse', 'HEAD')
      await pool.query('INSERT INTO issues(id,"userId","workspaceId",title,content,status,priority,scope) VALUES($1,$2,$3,\'Task review fixture\',\'{"type":"doc","content":[]}\',\'doing\',\'normal\',\'workspace\')',
        [taskId, owner.id, where.id])
      await pool.query('INSERT INTO mikka_team_issues("issueId","teamId","workspaceId","userId") VALUES($1,$2,$3,$4)',
        [taskId, where.teamId, where.id, owner.id])
      await pool.query('INSERT INTO devices(id,"ownerId",name,kind) VALUES($1,$2,\'Task review fixture\',\'local\')', [deviceId, owner.id])
      await pool.query('INSERT INTO agents(id,"userId",name,harness,"deviceId") VALUES($1,$2,$3,\'codex\',$4)',
        [agentId, owner.id, 'Task review ' + runId, deviceId])
      await pool.query('INSERT INTO device_repos(id,"userId","deviceId","repoPath","remoteUrl") VALUES($1,$2,$3,$4,$5)',
        [repoId, owner.id, deviceId, remoteKey(remote), remote])
      await pool.query('INSERT INTO device_tokens(id,"userId","tokenHash","expiresAt") VALUES($1,$2,$3,now()+interval \'1 hour\')',
        [tokenId, owner.id, hash(randomUUID())])
      await pool.query('INSERT INTO agent_runs(id,"userId","issueId","agentId","deviceId","deviceRepoId","deviceTokenId",status,"worktreePath","leaseExpiresAt","agentDefinition") ' +
        'VALUES($1,$2,$3,$4,$5,$6,$7,\'running\',$8,now()+interval \'10 minutes\',$9)',
      [runId, owner.id, taskId, agentId, deviceId, repoId, tokenId, worktree,
        { executionIdentity: { workspaceId: where.id }, repositoryAdmission: { workspaceId: where.id, remoteKey: remoteKey(remote) } }])
      const who = actor(owner, where.id), viewer = actor(member, where.id)
      const identity = (await resolveRunWorktree(pool, pool, who, runId, repoId)).identity
      const entry: JournalEntry = { assignment: runAssignmentSchema.parse({ runId, issueId: taskId, repoId, deviceId,
        remoteUrl: remote, baseBranch: 'main', harness: 'codex', prompt: 'Read this exact task.', kind: 'implement' }),
      state: 'running', sessionId: null, worktree, baseCommit: baseSha, lastSeq: 0, error: null, updatedAt: new Date().toISOString() }
      for (const path of ['alpha.txt', 'beta.txt', 'gamma.txt']) await writeFile(join(worktree, path), 'after ' + path + '\nstable\n')
      return { where, runId, repoId, taskId, deviceId, tokenId, agentId, repository, worktree, baseSha, who, viewer, identity, entry }
    }
    type Fixture = Awaited<ReturnType<typeof fixture>>
    async function checkpoint(f: Fixture) {
      const captured = await takeCheckpoint({ repoPath: f.repository, worktree: f.worktree, baseCommit: f.baseSha, repoId: f.repoId })
      assert.ok(captured)
      const proof = checkpointReviewEvidence.parse(captured.checkpoint.review)
      assert.equal(proof.reason, null)
      assert.ok(proof.blobs.length > 0, 'checkpoint content comes from complete real Git blob proofs')
      const mask = await secretMaskerFor({ workspaceId: f.where.id, ownerId: owner.id })
      const prepared = prepareCheckpointReview(captured.checkpoint, f.repoId, mask)
      assert.equal(prepared.reason, null)
      return withReviewTransaction(pool, pool, f.who, f.runId, f.repoId, async (tx, scope) => {
        await retainCheckpointReview(tx, scope, prepared, new Date(captured.checkpoint.takenAt), mask)
        const { rows: [saved] } = await tx.query<{ snapshotId: string; reason: string | null }>(
          'SELECT "snapshotId",reason FROM coding_workspace_checkpoint_reviews WHERE "runId"=$1', [f.runId])
        assert.ok(saved?.snapshotId); assert.equal(saved.reason, null)
        return readDiffSnapshot(tx, scope, saved.snapshotId)
      }, { live: f.identity })
    }
    const stop = (f: Fixture) => pool.query('UPDATE agent_runs SET status=\'stopped\',"stopRequestedAt"=now(),"finishedAt"=now() WHERE id=$1', [f.runId])
    async function localSnapshot(f: Fixture, request: Extract<WorkspaceReadCommand['request'], { kind: 'diff_snapshot' }> = {
      kind: 'diff_snapshot', source: 'working',
    }) {
      const command: WorkspaceReadCommand = { id: randomUUID(), identity: f.identity, request,
        expiresAt: new Date(Date.now() + 15_000).toISOString() }
      const mask = await secretMaskerFor({ workspaceId: f.where.id, ownerId: owner.id })
      const receipt = workspaceReadReceipt.parse(await readWorkspaceDiffReceipt(command, f.entry, f.repository))
      const result = validateDiffReceipt(request, receipt, mask)
      assert.ok(result?.ok && result.kind === 'diff_snapshot')
      const snapshot = await withReviewTransaction(pool, pool, f.who, f.runId, f.repoId,
        (tx, scope) => retainDiffSnapshot(tx, scope, { revision: result.revision, files: result.files }, mask), { live: f.identity })
      return { snapshot, revision: result.revision, files: result.files }
    }
    async function commitSnapshot(f: Fixture) {
      await git(f.worktree, 'add', '--all'); await git(f.worktree, 'commit', '-qm', 'Explicit review commit filter')
      return localSnapshot(f, { kind: 'diff_snapshot', source: 'commit', baseSha: f.baseSha, headSha: await git(f.worktree, 'rev-parse', 'HEAD') })
    }
    async function retainPull(f: Fixture, native: Awaited<ReturnType<typeof localSnapshot>>, number: number, factory?: DiffSnapshot['factory']) {
      assert.equal(native.revision.source, 'commit')
      const baseSha = native.revision.baseSha!, headSha = native.revision.headSha!
      const sourceAccess = { kind: 'github' as const, repositoryId: '61393725', manifestComplete: true as const,
        pullRequestNumber: number, pullRequestBaseSha: baseSha }
      const files: DiffFileMetadata[] = native.files.map(file => {
        const metadata = { ...file, github: { repositoryId: sourceAccess.repositoryId, patchSha256: null, page: null } }
        return { ...metadata, fileVersion: diffFileVersion(f.repoId, native.revision, metadata) }
      })
      const mask = await secretMaskerFor({ workspaceId: f.where.id, ownerId: owner.id })
      return withReviewTransaction(pool, pool, f.who, f.runId, f.repoId, (tx, scope) => retainDiffSnapshot(tx, scope, {
        revision: manifestRevision('pull_request', baseSha, headSha, native.revision.treeSha, files, sourceAccess), files, sourceAccess,
        pullRequest: { number, url: `https://github.com/mikka-fixtures/task-review/pull/${number}`, baseSha, headSha, state: 'open' },
        ...(factory ? { factory } : {}),
      }, mask), { live: f.identity })
    }
    const associatePull = (f: Fixture, number: number) => pool.query(`INSERT INTO run_publications
      ("runId","userId","issueId","remoteUrl","remoteKey",status,"pullRequest") VALUES($1,$2,$3,$4,$5,'published',$6)
      ON CONFLICT("runId") DO UPDATE SET status='published',"pullRequest"=EXCLUDED."pullRequest"`,
    [f.runId, owner.id, f.taskId, remote, remoteKey(remote), { url: `https://github.com/mikka-fixtures/task-review/pull/${number}`, state: 'open' }])
    const external = (verify: ExternalDiffProvider['verify']): ExternalDiffProvider => ({ verify,
      capture: async () => { assert.fail('summary reads must not capture a new native source') },
      file: async () => { assert.fail('summary reads must not fetch native file contents') },
    })
    const input = (f: Fixture, query: Record<string, unknown>, who = f.who): TaskReviewHttpInput => ({
      request: new Request('http://127.0.0.1:3199/api/tasks/' + f.taskId + '/review'), actor: who, deps, taskId: f.taskId, input: query,
    })
    async function render<T>(result: TaskReviewHttpResult, who: ReviewActor): Promise<T> {
      assert.ok(result.context, 'a real Task source must reach the protected renderer')
      return withReviewTransaction(pool, pool, who, result.context.scope.identity.runId, result.context.scope.identity.repoId,
        async (tx, scope) => (await result.render(tx, scope)).body as T)
    }
    async function httpPage(f: Fixture, query: Record<string, unknown>, person = owner) {
      const { rows: [session] } = await pool.query<{ token: string }>('SELECT token FROM "session" WHERE id=$1', [person.sessionId])
      assert.ok(session)
      const search = new URLSearchParams(Object.entries({ workspaceId: f.where.id, ...query }).map(([key, value]) => [key, String(value)]))
      return readReviewHttp(new Request(`http://127.0.0.1:3199/api/tasks/${f.taskId}/review?${search}`, {
        headers: { authorization: 'Bearer ' + session.token },
      }), { params: Promise.resolve({ taskId: f.taskId }) })
    }
    async function captureRoutes(f: Fixture, native: Awaited<ReturnType<typeof localSnapshot>>, snapshot: DiffSnapshot) {
      const prefix = '/repos/mikka-fixtures/task-review', base = native.revision.baseSha!, head = native.revision.headSha!
      nativeReads.set(`${prefix}/compare/${base}...${head}`, { base_commit: { sha: base }, merge_base_commit: { sha: base } })
      nativeReads.set(`${prefix}/pulls/${snapshot.pullRequest!.number}/files`, native.files.map(file => ({ filename: file.path,
        status: file.status === 'deleted' ? 'removed' : file.status, sha: file.newBlob ?? file.oldBlob,
        additions: file.additions, deletions: file.deletions })))
      for (const commit of [base, head]) {
        const tree = await git(f.worktree, 'rev-parse', commit + '^{tree}')
        const entries = (await git(f.worktree, 'ls-tree', '-r', '-l', '-z', commit)).split('\0').filter(Boolean).map(line => {
          const match = /^([0-7]+) (blob) ([a-f0-9]+)\s+(\d+)\t(.+)$/.exec(line)
          assert.ok(match, 'fixture trees come from the actual Git object database')
          return { mode: match[1], type: match[2], sha: match[3], size: Number(match[4]), path: match[5] }
        })
        nativeReads.set(`${prefix}/git/commits/${commit}`, { sha: commit, tree: { sha: tree } })
        nativeReads.set(`${prefix}/git/trees/${tree}`, { sha: tree, truncated: false, tree: entries })
      }
    }
    const page = async (f: Fixture, query: Record<string, unknown>, who = f.who) => render<Page>(await readTaskReview(input(f, query, who)), who)
    const mark = async (f: Fixture, value: Record<string, unknown>, who = f.who) =>
      render<Mark>(await markTaskReviewFiles(input(f, value, who)), who)
    const file = async (f: Fixture, snapshot: DiffSnapshot, path = 'alpha.txt', who = f.who, cursor?: string) =>
      render<File>(await readTaskReviewFile(input(f, { ...reference(snapshot), path, ...(cursor ? { cursor } : {}) }, who)), who)
    async function anchor(f: Fixture, snapshot: DiffSnapshot, path = 'alpha.txt') {
      const scope = await resolveReviewScope(pool, pool, f.who, f.runId, f.repoId)
      const stored = await readStoredDiffFile(pool, scope, snapshot, path, await secretMaskerFor({ workspaceId: f.where.id, ownerId: owner.id }))
      assert.ok(stored.patch)
      return taskCommentAnchor(stored.patch, { path, line: 1, side: 'new', body: 'Fixture' })
    }
    type Comment = { id: string; anchor: ReviewAnchor; body: string }
    async function batch(f: Fixture, snapshot: DiffSnapshot, comments: Comment[], options: {
      destination?: 'agent' | 'github'; state?: 'prepared' | 'uncertain' | 'accepted'; at?: string;
    } = {}) {
      const scope = await resolveReviewScope(pool, pool, f.who, f.runId, f.repoId), id = randomUUID()
      const destination = options.destination ?? 'agent', state = options.state ?? 'accepted'
      const frozen = frozenReviewBatch.parse({ version: 1, sourceVersion: snapshot.revision.version, runId: f.runId, repoId: f.repoId,
        commentIds: comments.map(comment => comment.id), ...(destination === 'agent'
          ? { agent: { text: 'Frozen task review', comments, note: '', failedCheckRefs: [] } }
          : { native: { githubAccountId: '12345', write: { kind: 'github_review', event: 'COMMENT', note: '', comments } } }) })
      await pool.query('INSERT INTO coding_workspace_review_batches(id,"boardId","snapshotId","userId",fingerprint,destination,state,input,receipt,"updatedAt") ' +
        'VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [id, scope.boardId, snapshot.id, owner.id, hash(id), destination, state, frozen,
        { batchId: id, destination, state, sourceVersion: snapshot.revision.version, revision: 0,
          delivery: state === 'accepted' ? { kind: destination === 'agent' ? 'run_message' : 'github_review', id: randomUUID() } : null },
        options.at ?? new Date().toISOString()])
      return id
    }
    async function extraRun(f: Fixture, who: User, seconds: number) {
      const id = randomUUID(), agentId = randomUUID()
      await pool.query('INSERT INTO agents(id,"userId",name,harness) VALUES($1,$2,$3,\'codex\')', [agentId, who.id, 'Other thread ' + id])
      await pool.query('INSERT INTO agent_runs(id,"userId","issueId","agentId",status,"createdAt","agentDefinition") ' +
        'VALUES($1,$2,$3,$4,\'stopped\',clock_timestamp()+$5*interval \'1 second\',$6)',
      [id, who.id, f.taskId, agentId, seconds, { executionIdentity: { workspaceId: f.where.id } }])
      return id
    }
    async function factoryCheck(f: Fixture, stage: 'review' | 'verify' | 'monitor', seconds: number) {
      const runId = await extraRun(f, owner, seconds), taskId = randomUUID(), attemptId = randomUUID(), sourceEventId = randomUUID()
      const tx = await pool.connect()
      try {
        await tx.query('BEGIN')
        await tx.query('INSERT INTO coordinator_events(id,"userId","issueId",kind,"dedupeKey",payload) VALUES($1::uuid,$2,$3,\'user_message\',$1::text,\'{"text":"Review fixture"}\')',
          [sourceEventId, owner.id, f.taskId])
        await tx.query('INSERT INTO factory_tasks(id,"userId","issueId","sourceEventId",route,stage,status,revision,"attemptId",reason) ' +
          'VALUES($1,$2,$3,$4,$5,$6,\'running\',1,$7,\'Task review check fixture\')',
        [taskId, owner.id, f.taskId, sourceEventId, { issueId: f.taskId, sourceEventId, eventId: randomUUID(), rationale: 'Fixture' }, stage, attemptId])
        await tx.query('INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason,output) ' +
          'VALUES($1,$2,$3,1,1,\'running\',$4,\'Task review check fixture\',$5)', [attemptId, taskId, stage, runId, { requestEpoch: sourceEventId }])
        await tx.query('COMMIT')
      } catch (error) { await tx.query('ROLLBACK'); throw error } finally { tx.release() }
      return runId
    }

    await t.test('selected source permits the owner and current Team viewer, but rejects another Task, workspace and nonmember', async () => {
      const f = await fixture(), snapshot = await checkpoint(f), elsewhere = await workspace()
      for (const who of [f.who, f.viewer]) {
        const selected = await selectedTaskReview(deps, who, f.taskId, reference(snapshot))
        assert.equal(selected.ownerId, owner.id); assert.equal(selected.scope.identity.runId, f.runId)
        assert.equal(selected.snapshot.id, snapshot.id)
      }
      await assert.rejects(() => selectedTaskReview(deps, actor(owner, elsewhere.id), f.taskId, reference(snapshot)), code('workspace_not_found'))
      await assert.rejects(() => selectedTaskReview(deps, actor(outsider, f.where.id), f.taskId, reference(snapshot)), code('workspace_not_found'))
      const otherTask = randomUUID()
      await pool.query('INSERT INTO issues(id,"userId","workspaceId",title,content,status,priority,scope) VALUES($1,$2,$3,\'Other task\',\'{"type":"doc","content":[]}\',\'doing\',\'normal\',\'workspace\')', [otherTask, owner.id, f.where.id])
      await pool.query('INSERT INTO mikka_team_issues("issueId","teamId","workspaceId","userId") VALUES($1,$2,$3,$4)',
        [otherTask, f.where.teamId, f.where.id, owner.id])
      await assert.rejects(() => selectedTaskReview(deps, f.who, otherTask, reference(snapshot)), code('workspace_not_found'))
      await assert.rejects(() => selectedTaskReview(deps, f.who, f.taskId, { snapshotId: snapshot.id, sourceVersion: '0'.repeat(64) }),
        code('workspace_snapshot_outdated'))
    })

    await t.test('current Task follows its persisted owner, excluding the viewer thread and newer Factory checks', async () => {
      const f = await fixture(); await checkpoint(f)
      const viewerRun = await extraRun(f, member, 10)
      const checks: string[] = []
      for (const [index, stage] of (['review', 'verify', 'monitor'] as const).entries()) checks.push(await factoryCheck(f, stage, 20 + index))
      for (const who of [f.who, f.viewer]) {
        const current = await currentTaskReview(deps, who, f.taskId)
        assert.ok(current)
        assert.equal(current.scope.identity.runId, f.runId)
        assert.notEqual(current.scope.identity.runId, viewerRun)
        assert.ok(!checks.includes(current.scope.identity.runId))
        assert.equal(current.ownerId, owner.id); assert.equal(current.scope.identity.repoId, f.repoId)
      }
    })

    await t.test('resource locators follow the Task owner source and real continuation root without changing resource access', async () => {
      const f = await fixture(); await checkpoint(f)
      await extraRun(f, member, 10)
      await factoryCheck(f, 'review', 20)
      for (const who of [f.who, f.viewer]) {
        const value = await render<ReviewResources>(await readTaskReviewResources(input(f, {}, who)), who)
        assert.deepEqual(value, { taskId: f.taskId, workspace: { runId: f.runId, repoId: f.repoId, workspaceId: f.where.id },
          run: { id: f.runId, threadId: f.runId, status: 'running' }, previewUrl: null,
          interactiveTerminalAvailable: false, live: { workspaceId: f.where.id } })
      }
      await assert.rejects(() => readTaskReviewResources(input(f, { runId: randomUUID() })))
      await assert.rejects(() => readTaskReviewResources(input(f, {}, actor(outsider, f.where.id))), code('workspace_not_found'))
      const continued = await extraRun(f, owner, 30)
      await pool.query(`UPDATE agent_runs SET "continuesRunId"=$2,"workspaceId"=$3,"deviceId"=$4,"deviceRepoId"=$5,
        "agentDefinition"=$6 WHERE id=$1`, [continued, f.runId, f.where.id, f.deviceId, f.repoId,
        { executionIdentity: { workspaceId: f.where.id }, repositoryAdmission: { workspaceId: f.where.id, remoteKey: remoteKey(remote) } }])
      const current = await render<ReviewResources>(await readTaskReviewResources(input(f, {})), f.who)
      assert.equal(current.run?.id, continued); assert.equal(current.run?.threadId, f.runId)
      assert.equal(current.workspace?.runId, continued)
    })

    await t.test('resource read preserves null, latest-run races and current membership rejection', async () => {
      const f = await fixture(); await checkpoint(f)
      const pending = await readTaskReviewResources(input(f, {}))
      await extraRun(f, owner, 10)
      await assert.rejects(() => render<ReviewResources>(pending, f.who), code('workspace_snapshot_outdated'))
      const viewer = await fixture(); await checkpoint(viewer)
      const retained = await readTaskReviewResources(input(viewer, {}, viewer.viewer))
      await pool.query('UPDATE mikka_workspace_members SET status=\'removed\' WHERE "workspaceId"=$1 AND "userId"=$2', [viewer.where.id, member.id])
      await assert.rejects(() => render<ReviewResources>(retained, viewer.viewer), code('workspace_not_found'))
      const empty = await fixture()
      await pool.query('DELETE FROM agent_runs WHERE id=$1', [empty.runId])
      assert.equal((await readTaskReviewResources(input(empty, {}))).context, null)
    })

    await t.test('preview uses only this run current Factory candidate and newest verified successful receipt', async () => {
      const f = await fixture(); await checkpoint(f); await stop(f)
      const reviewRun = await factoryCheck(f, 'review', 10)
      const { rows: [attempt] } = await pool.query<{ id: string; taskId: string }>('SELECT id,"taskId" FROM factory_attempts WHERE "runId"=$1', [reviewRun])
      const candidateId = randomUUID()
      await pool.query(`INSERT INTO factory_candidates(id,"taskId",sha,repository,environment,scope,"runId",kind)
        VALUES($1,$2,$3,'mikka-fixtures/task-review','preview','Resource preview fixture',$4,'repository')`, [candidateId, attempt!.taskId, f.baseSha, f.runId])
      await pool.query('UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1', [attempt!.taskId, candidateId])
      async function publication(url: string, minute: number) {
        const id = randomUUID(), approvalId = randomUUID(), target = 'resource-preview-' + minute
        await pool.query(`INSERT INTO factory_approvals(id,"taskId","candidateId","attemptId","userId","principalId","humanSessionId","eventId",request,candidate,
          action,target,"evidenceDigest",evidence,"approvedRevision","publishAttemptId","publishRevision","expiresAt")
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}','{}','deploy_preview',$9,'fixture','[]',1,$4,1,now()+interval '1 hour')`,
        [approvalId, attempt!.taskId, candidateId, attempt!.id, owner.id, 'session:' + owner.sessionId, owner.sessionId, randomUUID(), target])
        await pool.query(`INSERT INTO factory_publications(id,"approvalId","taskId","candidateId",action,target,"eventId",request,status,receipt,"finishedAt")
          VALUES($1,$2,$3,$4,'deploy_preview',$5,$6,'{}','succeeded',$7,clock_timestamp()+$8*interval '1 minute')`,
        [id, approvalId, attempt!.taskId, candidateId, target, randomUUID(), { verifiedTarget: { reference: url } }, minute])
        return id
      }
      const read = async () => render<ReviewResources>(await readTaskReviewResources(input(f, {})), f.who)
      await publication('https://verified-preview.example.test/', 1)
      assert.equal((await read()).previewUrl, 'https://verified-preview.example.test/')
      const newer = await publication('http://unverified-preview.example.test/', 2)
      assert.equal((await read()).previewUrl, null, 'never fall back to the older https receipt')
      for (const url of ['https://user:secret@preview.example.test/', 'https://preview.example.test/?token=private']) {
        await pool.query('UPDATE factory_publications SET receipt=$2 WHERE id=$1', [newer, { verifiedTarget: { reference: url } }])
        assert.equal((await read()).previewUrl, null)
      }
      await pool.query('UPDATE factory_publications SET receipt=$2 WHERE id=$1', [newer, { verifiedTarget: { reference: 'https://verified-preview.example.test/' } }])
      await pool.query('UPDATE factory_candidates SET repository=\'foreign/repository\' WHERE id=$1', [candidateId])
      assert.equal((await read()).previewUrl, null, 'the candidate must match the retained repository identity')
      await pool.query('UPDATE factory_candidates SET repository=\'mikka-fixtures/task-review\',"runId"=$2 WHERE id=$1', [candidateId, reviewRun])
      assert.equal((await read()).previewUrl, null, 'another Factory run cannot provide the current Task run preview')
    })

    await t.test('frozen source remains readable after device/repo deletion, but fresh Team and membership gates still apply', async () => {
      const f = await fixture(), snapshot = await checkpoint(f)
      await pool.query('UPDATE agent_runs SET status=\'stopped\',"stopRequestedAt"=now(),"finishedAt"=now() WHERE id=$1', [f.runId])
      await pool.query('DELETE FROM devices WHERE id=$1', [f.deviceId])
      assert.equal((await pool.query('SELECT 1 FROM device_repos WHERE id=$1', [f.repoId])).rowCount, 0)
      assert.equal((await currentTaskReview(deps, f.viewer, f.taskId))?.scope.identity.repoId, f.repoId)
      assert.match((await file(f, snapshot, 'alpha.txt', f.viewer)).file.patch ?? '', /\+after alpha\.txt/)
      await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [f.where.id, member.id])
      await assert.rejects(() => selectedTaskReview(deps, f.viewer, f.taskId, reference(snapshot)), code('workspace_not_found'))
      await pool.query('DELETE FROM mikka_team_issues WHERE "issueId"=$1', [f.taskId])
      // A bound workspace Task does not require a Team link; the owner keeps
      // the retained source, while the suspended member was denied above.
      assert.equal((await selectedTaskReview(deps, f.who, f.taskId, reference(snapshot)))?.taskId, f.taskId)
    })

    await t.test('moving the Task to another workspace does not move the retained source authority', async () => {
      const f = await fixture(), snapshot = await checkpoint(f), elsewhere = await workspace()
      await pool.query('DELETE FROM mikka_team_issues WHERE "issueId"=$1', [f.taskId])
      await pool.query('INSERT INTO mikka_team_issues("issueId","teamId","workspaceId","userId") VALUES($1,$2,$3,$4)',
        [f.taskId, elsewhere.teamId, elsewhere.id, owner.id])
      await assert.rejects(() => selectedTaskReview(deps, f.who, f.taskId, reference(snapshot)), code('workspace_not_found'))
      await assert.rejects(() => selectedTaskReview(deps, actor(owner, elsewhere.id), f.taskId, reference(snapshot)), code('workspace_not_found'))
    })

    await t.test('checkpoint page and summary render real counts and per-viewer reviewed marks without source proofs', async () => {
      const f = await fixture(), snapshot = await checkpoint(f)
      const scope = await resolveReviewScope(pool, pool, f.who, f.runId, f.repoId)
      const { rows: [entry] } = await pool.query<{ metadata: { fileVersion: string } }>(
        'SELECT metadata FROM coding_workspace_snapshot_files WHERE "snapshotId"=$1 AND path=\'alpha.txt\'', [snapshot.id])
      await pool.query('INSERT INTO coding_workspace_reviewed_files("boardId","userId",path,"fileVersion") VALUES($1,$2,\'alpha.txt\',$3)',
        [scope.boardId, owner.id, entry.metadata.fileVersion])
      const own = await page(f, { ...reference(snapshot), limit: 2 })
      assert.equal(own.summary.files, 3); assert.equal(own.summary.additions, 3); assert.equal(own.summary.deletions, 3)
      assert.equal(own.summary.countsKnown, true); assert.equal(own.summary.checks, null)
      assert.equal(own.diff.source.kind, 'checkpoint'); assert.equal(own.diff.live, false); assert.equal(own.diff.empty, false)
      assert.deepEqual(own.diff.reviewRef, reference(snapshot))
      assert.deepEqual(own.diff.files.map(value => value.path), ['alpha.txt', 'beta.txt'])
      assert.equal(own.diff.files[0]!.viewed, true); assert.equal(own.diff.files[0]!.patch, null)
      assert.equal((await page(f, { ...reference(snapshot), limit: 2 }, f.viewer)).diff.files[0]!.viewed, false)
      await stop(f)
      const summary = await render<Summary>(await readTaskReviewSummary(input(f, {})), f.who)
      assert.deepEqual(summary.reviewRef, reference(snapshot)); assert.equal(summary.files, 3)
      assert.equal(summary.permissions.canSend, true)
      const shared = await render<Summary>(await readTaskReviewSummary(input(f, {}, f.viewer)), f.viewer)
      assert.equal(shared.permissions.canSend, false)
      const serialized = JSON.stringify(await file(f, snapshot))
      for (const privateKey of ['base64', 'rawBlob', 'rawSize', 'workingVersion', 'repositoryKey', 'tokenHash', 'blobs'])
        assert.ok(!serialized.includes('"' + privateKey + '"'), 'public projection excludes ' + privateKey)
    })

    await t.test('reviewed writes replay once for the same viewer and remain independent for each Task member', async () => {
      const f = await fixture(), snapshot = await checkpoint(f), initial = await page(f, reference(snapshot))
      const revision = initial.diff.boardRevision
      assert.ok(revision !== null)
      const alpha = initial.diff.files.find(value => value.path === 'alpha.txt')!
      const request = { reviewRef: reference(snapshot), idempotencyKey: 'review-alpha', expectedRevision: revision,
        files: [{ path: alpha.path, fileVersion: alpha.fileVersion, reviewed: true }] }
      const receipt = await mark(f, request)
      assert.deepEqual(receipt.reviewRef, reference(snapshot)); assert.equal(receipt.action, 'reviewed')
      assert.equal(receipt.revision, revision + 1); assert.equal(receipt.changed, 1)
      const scope = await resolveReviewScope(pool, pool, f.who, f.runId, f.repoId)
      const saved = async () => (await pool.query('SELECT "userId",path,"fileVersion","reviewedAt" FROM coding_workspace_reviewed_files WHERE "boardId"=$1 ORDER BY "userId",path', [scope.boardId])).rows
      const beforeReplay = await saved()
      assert.deepEqual(await mark(f, request), receipt)
      assert.deepEqual(await saved(), beforeReplay, 'a retry must not rewrite reviewedAt')
      assert.equal((await file(f, snapshot)).file.viewed, true)
      assert.equal((await file(f, snapshot, alpha.path, f.viewer)).file.viewed, false)
      const memberReceipt = await mark(f, { ...request, expectedRevision: receipt.revision }, f.viewer)
      assert.equal(memberReceipt.revision, receipt.revision + 1)
      assert.notEqual(memberReceipt.requestId, receipt.requestId, 'the same client key is scoped to the acting member')
      assert.equal((await file(f, snapshot, alpha.path, f.viewer)).file.viewed, true)
      const unmark = await mark(f, { ...request, idempotencyKey: 'unreview-alpha', expectedRevision: memberReceipt.revision,
        files: [{ ...request.files[0]!, reviewed: false }] })
      assert.equal(unmark.revision, revision + 3)
      assert.deepEqual(await mark(f, request), receipt, 'even after an undo, an old request remains its original receipt')
      assert.equal((await file(f, snapshot)).file.viewed, false)
      assert.equal((await file(f, snapshot, alpha.path, f.viewer)).file.viewed, true)
      assert.equal((await page(f, reference(snapshot))).diff.boardRevision, unmark.revision)
      assert.deepEqual((await saved()).map(row => ({ userId: row.userId, path: row.path, fileVersion: row.fileVersion })),
        [{ userId: member.id, path: alpha.path, fileVersion: alpha.fileVersion }])
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM coding_workspace_review_receipts WHERE "boardId"=$1', [scope.boardId])).rows[0].count, 3)
    })

    await t.test('reviewed writes reject mixed references and file versions, and concurrent compare-and-swap admits one mutation', async () => {
      const f = await fixture(), first = await checkpoint(f), initial = await page(f, reference(first))
      const revision = initial.diff.boardRevision
      assert.ok(revision !== null)
      await writeFile(join(f.worktree, 'alpha.txt'), 'a different reviewed source\nstable\n')
      const second = await checkpoint(f)
      assert.equal(first.revision.headSha, second.revision.headSha); assert.notEqual(first.revision.version, second.revision.version)
      const scope = await resolveReviewScope(pool, pool, f.who, f.runId, f.repoId)
      const state = async () => ({
        board: (await pool.query('SELECT revision FROM coding_workspace_review_boards WHERE id=$1', [scope.boardId])).rows,
        marks: (await pool.query('SELECT * FROM coding_workspace_reviewed_files WHERE "boardId"=$1 ORDER BY "userId",path', [scope.boardId])).rows,
        receipts: (await pool.query('SELECT * FROM coding_workspace_review_receipts WHERE "boardId"=$1 ORDER BY "userId","requestId"', [scope.boardId])).rows,
      })
      const requests = initial.diff.files.slice(0, 2).map(value => ({ reviewRef: reference(first),
        idempotencyKey: 'concurrent-' + value.path, expectedRevision: revision,
        files: [{ path: value.path, fileVersion: value.fileVersion, reviewed: true }] }))
      const before = await state()
      await assert.rejects(() => mark(f, { ...requests[0]!, idempotencyKey: 'wrong-file-version',
        files: [{ ...requests[0]!.files[0]!, fileVersion: hash('another immutable file version') }] }), code('workspace_snapshot_outdated'))
      await assert.rejects(() => mark(f, { ...requests[0]!, idempotencyKey: 'mixed-reference',
        reviewRef: { snapshotId: first.id, sourceVersion: second.revision.version } }), code('workspace_snapshot_outdated'))
      assert.deepEqual(await state(), before, 'invalid evidence must leave no mark, receipt or revision change')
      const outcomes = await Promise.allSettled(requests.map(value => mark(f, value)))
      const accepted = outcomes.filter(value => value.status === 'fulfilled'), rejected = outcomes.filter(value => value.status === 'rejected')
      assert.equal(accepted.length, 1); assert.equal(rejected.length, 1)
      assert.ok(code('workspace_review_conflict')(rejected[0]!.reason))
      assert.equal(accepted[0]!.value.revision, revision + 1)
      const after = await state()
      assert.deepEqual(after.board, [{ revision: revision + 1 }]); assert.equal(after.marks.length, 1); assert.equal(after.receipts.length, 1)
      const winner = requests[outcomes.findIndex(value => value.status === 'fulfilled')]!
      await assert.rejects(() => mark(f, { ...winner, files: [{ ...winner.files[0]!, reviewed: false }] }), code('workspace_review_conflict'))
      await assert.rejects(() => mark(f, { ...winner, idempotencyKey: 'stale-revision' }), code('workspace_review_conflict'))
      assert.deepEqual(await state(), after, 'conflicting replay and stale revision must not add a second mutation')
    })

    await t.test('only-unreviewed pagination binds the filter and revision while preserving each viewer marks', async () => {
      const f = await fixture(), snapshot = await checkpoint(f), initial = await page(f, reference(snapshot))
      const revision = initial.diff.boardRevision
      assert.ok(revision !== null)
      const alpha = initial.diff.files.find(value => value.path === 'alpha.txt')!
      const receipt = await mark(f, { reviewRef: reference(snapshot), idempotencyKey: 'review-first', expectedRevision: revision,
        files: [{ path: alpha.path, fileVersion: alpha.fileVersion, reviewed: true }] })
      const first = await page(f, { ...reference(snapshot), unreviewed: 'true', limit: 1 })
      assert.equal(first.diff.boardRevision, receipt.revision)
      assert.deepEqual(first.diff.files.map(value => [value.path, value.viewed]), [['beta.txt', false]])
      assert.ok(first.diff.nextCursor)
      const last = await page(f, { cursor: first.diff.nextCursor, limit: 1 })
      assert.deepEqual(last.diff.reviewRef, reference(snapshot))
      assert.deepEqual(last.diff.files.map(value => [value.path, value.viewed]), [['gamma.txt', false]])
      assert.equal(last.diff.nextCursor, undefined)
      await assert.rejects(() => page(f, { cursor: first.diff.nextCursor, unreviewed: 'false' }), code('workspace_snapshot_outdated'))
      const all = await page(f, { ...reference(snapshot), unreviewed: 'false', limit: 1 })
      assert.ok(all.diff.nextCursor); assert.equal(all.diff.files[0]!.path, 'alpha.txt'); assert.equal(all.diff.files[0]!.viewed, true)
      await assert.rejects(() => page(f, { cursor: all.diff.nextCursor, unreviewed: 'true' }), code('workspace_snapshot_outdated'))
      const tampered = JSON.parse(Buffer.from(first.diff.nextCursor, 'base64url').toString('utf8')) as { unreviewed: boolean }
      tampered.unreviewed = false
      await assert.rejects(() => page(f, { cursor: Buffer.from(JSON.stringify(tampered)).toString('base64url') }), code('workspace_snapshot_outdated'))
      const memberPage = await page(f, { ...reference(snapshot), unreviewed: 'true', limit: 1 }, f.viewer)
      assert.deepEqual(memberPage.diff.files.map(value => [value.path, value.viewed]), [['alpha.txt', false]])
      const completed = await mark(f, { reviewRef: reference(snapshot), idempotencyKey: 'review-remaining', expectedRevision: receipt.revision,
        files: initial.diff.files.filter(value => value.path !== alpha.path).map(value => ({ path: value.path, fileVersion: value.fileVersion, reviewed: true })) })
      await assert.rejects(() => page(f, { cursor: first.diff.nextCursor }), code('workspace_review_conflict'))
      const none = await page(f, { ...reference(snapshot), unreviewed: 'true' })
      assert.equal(none.diff.boardRevision, completed.revision); assert.deepEqual(none.diff.files, [])
      assert.equal(none.diff.nextCursor, undefined); assert.equal(none.diff.empty, false, 'an exhausted filter does not turn a nonempty source into an empty diff')
      assert.equal(none.summary.files, 3)
    })

    await t.test('a member default read uses the retained working source without contacting the owner daemon or claiming it is live', async () => {
      const f = await fixture(), working = (await localSnapshot(f)).snapshot
      const shared = await page(f, {}, f.viewer)
      assert.deepEqual(shared.diff.reviewRef, reference(working)); assert.deepEqual(shared.summary.reviewRef, reference(working))
      assert.equal(shared.diff.source.kind, 'machine'); assert.equal(shared.diff.source.stale, true)
      assert.equal(shared.diff.live, false); assert.equal(shared.summary.running, true)
      assert.equal(shared.diff.files.length, 3); assert.equal(shared.summary.countsKnown, false)
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM coding_workspace_requests WHERE "runId"=$1', [f.runId])).rows[0].count, 0)
    })

    await t.test('an explicit real commit subset keeps the current whole-PR Task summary', async () => {
      const f = await fixture()
      await git(f.worktree, 'add', 'alpha.txt'); await git(f.worktree, 'commit', '-qm', 'Only alpha belongs to the selected commit')
      const selectedSha = await git(f.worktree, 'rev-parse', 'HEAD')
      const subset = await localSnapshot(f, { kind: 'diff_snapshot', source: 'commit', baseSha: f.baseSha, headSha: selectedSha })
      assert.deepEqual(subset.files.map(value => value.path), ['alpha.txt'])
      const complete = await commitSnapshot(f)
      assert.equal(complete.files.length, 3); assert.notEqual(complete.revision.headSha, selectedSha)
      await associatePull(f, 104)
      const whole = await retainPull(f, complete, 104)
      httpPulls.set(104, nativePull(whole, { files: 3 }))
      const sourceAccess = { kind: 'github' as const, repositoryId: '61393725', manifestComplete: true as const }
      const files = subset.files.map(value => {
        const metadata = { ...value, github: { repositoryId: sourceAccess.repositoryId, patchSha256: null, page: null } }
        return { ...metadata, fileVersion: diffFileVersion(f.repoId, subset.revision, metadata) }
      })
      const revision = manifestRevision('commit', f.baseSha, selectedSha, subset.revision.treeSha, files, sourceAccess)
      let captures = 0
      const verified: string[] = [], provider: ExternalDiffProvider = {
        ...external(async (_scope, selected) => { verified.push(selected.id) }),
        pullSummary: githubDiffProvider(pool, member.id).pullSummary,
        capture: async (scope, selection) => {
          captures++; assert.equal(scope.identity.runId, f.runId)
          assert.deepEqual(selection, { source: 'commit', baseSha: f.baseSha, headSha: selectedSha })
          return { revision, files, sourceAccess }
        },
      }
      const request = (query: Record<string, unknown>) => ({ ...input(f, query, f.viewer), deps: { ...deps, external: provider } })
      const filtered = await render<Page>(await readTaskReview(request({ ...reference(whole), commit: selectedSha })), f.viewer)
      assert.equal(captures, 1); assert.equal(filtered.diff.source.kind, 'commit'); assert.equal(filtered.diff.head, selectedSha)
      assert.deepEqual(filtered.diff.files.map(value => value.path), ['alpha.txt'])
      assert.deepEqual(filtered.summary.reviewRef, reference(whole)); assert.equal(filtered.summary.pr?.number, 104)
      assert.equal(filtered.summary.files, 3); assert.notDeepEqual(filtered.diff.reviewRef, filtered.summary.reviewRef)
      const current = await render<Summary>(await readTaskReviewSummary(request({})), f.viewer)
      assert.deepEqual({ ...filtered.summary, pr: { ...filtered.summary.pr, observedAt: current.pr?.observedAt },
        checks: { ...filtered.summary.checks, observedAt: current.checks?.observedAt } }, current)
      assert.deepEqual(verified, [filtered.diff.reviewRef!.snapshotId])
    })

    await t.test('PR state cache retains the newest per-viewer observation and wakes the run only for actual state changes', async () => {
      const f = await fixture(), native = await commitSnapshot(f)
      await associatePull(f, 105)
      const snapshot = await retainPull(f, native, 105)
      assert.equal(snapshot.pullRequest?.baseSha, f.baseSha)
      const observation = (state: ObservedPullState['state'], second: number): ObservedPullState => ({
        repositoryId: snapshot.sourceAccess!.repositoryId, number: snapshot.pullRequest!.number,
        headSha: snapshot.revision.headSha!, baseSha: f.baseSha, state,
        observedAt: new Date(Date.UTC(2026, 10, 8, 12, 0, second)).toISOString(),
      })
      const previousResume = wakeTransport.resume
      // Inspect the real commit queue, using its transport seam without starting a Workflow world.
      wakeTransport.resume = async () => undefined
      try {
        const key = 'workflow-wake:' + wakeTokens.threadMachine(f.runId)
        const store = async (value: ObservedPullState, changed: boolean, who = f.who) => {
          await withReviewTransaction(pool, pool, who, f.runId, f.repoId, async (tx, scope) => {
            assert.equal(hasCommitEffect(tx, key), false)
            await retainTaskPullState(tx, who, scope, snapshot, value)
            assert.equal(hasCommitEffect(tx, key), changed, 'timestamp-only refreshes and older results must not enqueue runChanged')
          })
          const { rows: [saved] } = await pool.query<{ observation: ObservedPullState }>(
            'SELECT observation FROM coding_workspace_pull_states WHERE "snapshotId"=$1 AND "userId"=$2', [snapshot.id, who.userId])
          assert.ok(saved)
          return saved.observation
        }
        assert.deepEqual(await store(observation('open', 1), true), observation('open', 1))
        assert.deepEqual(await store(observation('open', 1), false), observation('open', 1))
        assert.deepEqual(await store(observation('open', 3), false), observation('open', 3))
        assert.deepEqual(await store(observation('approved', 2), false), observation('open', 3), 'a slower request cannot overwrite a newer result')
        assert.deepEqual(await store(observation('closed', 3), false), observation('open', 3), 'equal timestamps do not replace an existing observation')
        assert.deepEqual(await store(observation('approved', 4), true), observation('approved', 4))
        assert.deepEqual(await store(observation('approved', 5), false), observation('approved', 5))
        assert.deepEqual(await store(observation('changes_requested', 6), true, f.viewer), observation('changes_requested', 6))
        await assert.rejects(() => store({ ...observation('merged', 7), headSha: hash('a different native head').slice(0, 40) }, false), code('workspace_snapshot_outdated'))
        assert.deepEqual((await pool.query('SELECT "userId",observation FROM coding_workspace_pull_states WHERE "snapshotId"=$1 ORDER BY "userId"', [snapshot.id])).rows,
          [{ userId: owner.id, observation: observation('approved', 5) }, { userId: member.id, observation: observation('changes_requested', 6) }]
            .sort((left, right) => left.userId.localeCompare(right.userId)))
        const provider = external(async () => {})
        for (const [who, expected] of [[f.who, observation('approved', 5)], [f.viewer, observation('changes_requested', 6)]] as const) {
          const summary = await render<Summary>(await readTaskReviewSummary({ ...input(f, {}, who), deps: { ...deps, external: provider } }), who)
          assert.equal(summary.pr?.state, expected.state); assert.equal(summary.pr?.observedAt, expected.observedAt)
          assert.deepEqual(summary.reviewRef, reference(snapshot))
        }
      } finally { wakeTransport.resume = previousResume }
    })

    await t.test('an active summary uses its working snapshot even after newer checkpoint and commit-filter reads', async () => {
      const f = await fixture(), working = (await localSnapshot(f)).snapshot
      const retained = await checkpoint(f), commit = (await commitSnapshot(f)).snapshot
      const scope = await resolveReviewScope(pool, pool, f.who, f.runId, f.repoId)
      assert.equal((await latestDiffSnapshot(pool, scope))?.id, commit.id, 'the unrelated commit really is the newest retained row')
      assert.notEqual(working.id, retained.id)
      assert.equal((await summarySnapshot(pool, scope))?.id, working.id)
      const summary = await render<Summary>(await readTaskReviewSummary(input(f, {})), f.who)
      assert.deepEqual(summary.reviewRef, reference(working)); assert.equal(summary.running, true)
      assert.equal(summary.files, 3); assert.equal(summary.countsKnown, false)
      assert.notDeepEqual(summary.reviewRef, reference(commit))
    })

    await t.test('an ended summary follows the latest checkpoint observation even when it deduplicates to an older snapshot', async () => {
      const f = await fixture(), first = await checkpoint(f)
      await writeFile(join(f.worktree, 'alpha.txt'), 'a later checkpoint observation\nstable\n')
      const second = await checkpoint(f)
      await writeFile(join(f.worktree, 'alpha.txt'), 'after alpha.txt\nstable\n')
      const latest = await checkpoint(f)
      assert.equal(latest.id, first.id); assert.notEqual(latest.id, second.id)
      const commit = (await commitSnapshot(f)).snapshot
      await stop(f)
      const scope = await resolveReviewScope(pool, pool, f.who, f.runId, f.repoId)
      assert.equal((await latestDiffSnapshot(pool, scope, 'checkpoint'))?.id, second.id)
      assert.equal((await latestDiffSnapshot(pool, scope))?.id, commit.id)
      assert.equal((await summarySnapshot(pool, scope))?.id, first.id)
      const summary = await render<Summary>(await readTaskReviewSummary(input(f, {})), f.who)
      assert.deepEqual(summary.reviewRef, reference(first)); assert.equal(summary.running, false)
      assert.equal(summary.countsKnown, true); assert.equal(summary.files, 3)
    })

    await t.test('an explicitly unavailable latest checkpoint returns no current review instead of an old good snapshot or commit filter', async () => {
      const f = await fixture(), good = await checkpoint(f)
      await localSnapshot(f)
      const commit = (await commitSnapshot(f)).snapshot
      const captured = await takeCheckpoint({ repoPath: f.repository, worktree: f.worktree, baseCommit: f.baseSha, repoId: f.repoId })
      assert.ok(captured)
      const mask = await secretMaskerFor({ workspaceId: f.where.id, ownerId: owner.id })
      const unavailable = prepareCheckpointReview({ ...captured.checkpoint, review: undefined }, f.repoId, mask)
      assert.equal(unavailable.reason, 'missing_evidence')
      await withReviewTransaction(pool, pool, f.who, f.runId, f.repoId,
        (tx, scope) => retainCheckpointReview(tx, scope, unavailable, new Date(captured.checkpoint.takenAt), mask), { live: f.identity })
      assert.deepEqual((await pool.query('SELECT "snapshotId",reason FROM coding_workspace_checkpoint_reviews WHERE "runId"=$1', [f.runId])).rows,
        [{ snapshotId: null, reason: 'missing_evidence' }])
      await stop(f)
      const scope = await resolveReviewScope(pool, pool, f.who, f.runId, f.repoId)
      assert.equal((await latestDiffSnapshot(pool, scope, 'checkpoint'))?.id, good.id)
      assert.equal((await latestDiffSnapshot(pool, scope))?.id, commit.id)
      assert.equal(await summarySnapshot(pool, scope), null)
      const summary = await render<Summary>(await readTaskReviewSummary(input(f, {})), f.who)
      assert.equal(summary.reviewRef, null); assert.equal(summary.files, null); assert.equal(summary.countsKnown, false)
      assert.equal(summary.additions, null); assert.equal(summary.deletions, null); assert.equal(summary.permissions.canSend, false)
      assert.match((await file(f, good)).file.patch ?? '', /\+after alpha\.txt/, 'the old snapshot remains explicitly readable as history')
    })

    await t.test('the summary selects the currently associated PR across A to B to A, excluding a different Factory tuple', async () => {
      const f = await fixture(), native = await commitSnapshot(f)
      await associatePull(f, 101)
      const a = await retainPull(f, native, 101)
      await associatePull(f, 102)
      const b = await retainPull(f, native, 102)
      await associatePull(f, 101)
      const verified: string[] = [], provider = external(async (scope, snapshot) => {
        assert.equal(scope.identity.runId, f.runId); verified.push(snapshot.id)
      })
      const request = (query: Record<string, unknown> = {}) => ({ ...input(f, query), deps: { ...deps, external: provider } })
      const summary = await render<Summary>(await readTaskReviewSummary(request()), f.who)
      assert.deepEqual(summary.reviewRef, reference(a)); assert.equal(summary.pr?.number, 101)
      assert.deepEqual(verified, [a.id])
      httpPulls.set(101, nativePull(a))
      const complete = await render<Page>(await readTaskReview({ ...request(reference(a)),
        deps: { ...deps, external: { ...provider, pullSummary: githubDiffProvider(pool, owner.id).pullSummary } } }), f.who)
      assert.deepEqual(complete.summary.reviewRef, summary.reviewRef); assert.deepEqual(complete.diff.reviewRef, summary.reviewRef)
      const pending = await readTaskReviewSummary(request())
      await associatePull(f, 102)
      await assert.rejects(() => render<Summary>(pending, f.who), code('workspace_snapshot_outdated'))
      assert.deepEqual((await render<Summary>(await readTaskReviewSummary(request()), f.who)).reviewRef, reference(b))
      await associatePull(f, 101)
      await writeFile(join(f.worktree, 'alpha.txt'), 'local work belonging to another Factory candidate\n')
      const otherNative = await commitSnapshot(f)
      const otherFactory = await retainPull(f, otherNative, 101, { taskId: randomUUID(), candidateId: randomUUID(),
        producerRunId: f.runId, sha: otherNative.revision.headSha! })
      const scope = await resolveReviewScope(pool, pool, f.who, f.runId, f.repoId)
      assert.equal((await latestDiffSnapshot(pool, scope, 'pull_request'))?.id, otherFactory.id)
      assert.equal((await summarySnapshot(pool, scope))?.id, a.id, 'matching the PR number alone cannot substitute another candidate')
      const restored = await render<Summary>(await readTaskReviewSummary(request()), f.who)
      assert.deepEqual(restored.reviewRef, reference(a)); assert.equal(verified.at(-1), a.id)
    })

    await t.test('a retained PR summary still requires the current viewer native access before returning metadata', async () => {
      const f = await fixture(), native = await commitSnapshot(f)
      await associatePull(f, 103)
      const snapshot = await retainPull(f, native, 103)
      await assert.rejects(() => readTaskReviewSummary(input(f, {})), code('workspace_review_github_unavailable'))
      await assert.rejects(() => readTaskReviewResources(input(f, {})), code('workspace_review_github_unavailable'))
      let verifies = 0
      const denied = external(async (scope, selected) => {
        verifies++;
        assert.equal(scope.identity.ownerId, owner.id); assert.equal(selected.id, snapshot.id)
        throw new WorkspaceReviewError('workspace_review_github_forbidden')
      })
      for (const who of [f.who, f.viewer]) await assert.rejects(() => readTaskReviewSummary({ ...input(f, {}, who),
        deps: { ...deps, external: denied } }), code('workspace_review_github_forbidden'))
      for (const who of [f.who, f.viewer]) await assert.rejects(() => readTaskReviewResources({ ...input(f, {}, who),
        deps: { ...deps, external: denied } }), code('workspace_review_github_forbidden'))
      assert.equal(verifies, 4)
    })

    await t.test('the summary displays live PR metadata after a push and before any PR snapshot capture', async () => {
      const f = await fixture(), native = await commitSnapshot(f)
      await associatePull(f, 106)
      const snapshot = await retainPull(f, native, 106)
      const live: GitHubPullSummary = { repositoryId: snapshot.sourceAccess!.repositoryId, number: 106, url: snapshot.pullRequest!.url,
        headSha: hash('a new GitHub push').slice(0, 40), baseSha: f.baseSha, state: 'changes_requested',
        observedAt: '2026-11-28T09:00:00.000Z', files: 9, additions: 42, deletions: 7, draft: false, mergeable: true,
        checks: { total: 4, passed: 2, failed: 1, pending: 1, neutral: 0, sha: hash('a new GitHub push').slice(0, 40),
          observedAt: '2026-11-28T09:00:00.000Z', fingerprint: hash('current native checks') } }
      const provider: ExternalDiffProvider = { ...external(async () => ({ isStale: true })),
        pullSummary: async () => live }
      const request = () => ({ ...input(f, {}), deps: { ...deps, external: provider } })
      const before = await pool.query('SELECT snapshot FROM coding_workspace_snapshots WHERE id=$1', [snapshot.id])
      const current = await render<Summary>(await readTaskReviewSummary(request()), f.who)
      assert.deepEqual({ files: current.files, additions: current.additions, deletions: current.deletions }, { files: 9, additions: 42, deletions: 7 })
      assert.equal(current.pr?.state, 'changes_requested'); assert.equal(current.countsKnown, true); assert.deepEqual(current.checks, live.checks)
      assert.equal(current.reviewRef, null); assert.equal(current.mergeTarget, null); assert.equal(current.permissions.canMerge, false)
      assert.deepEqual((await pool.query('SELECT snapshot FROM coding_workspace_snapshots WHERE id=$1', [snapshot.id])).rows, before.rows,
        'a metadata read must not recapture or rewrite immutable review evidence')
      await associatePull(f, 107)
      const next = { ...provider, pullSummary: async () => ({ ...live, number: 107, url: 'https://github.com/mikka-fixtures/task-review/pull/107' }) }
      const fresh = await render<Summary>(await readTaskReviewSummary({ ...input(f, {}), deps: { ...deps, external: next } }), f.who)
      assert.equal(fresh.pr?.number, 107); assert.equal(fresh.files, 9); assert.equal(fresh.reviewRef, null)
      const pending = await readTaskReviewSummary({ ...input(f, {}), deps: { ...deps, external: next } })
      await associatePull(f, 108)
      await assert.rejects(() => render<Summary>(pending, f.who), code('workspace_snapshot_outdated'),
        'the publication may not move to a different PR while GitHub is being read')
    })

    await t.test('the full page reads current PR state and checks over real GitHub HTTP while preserving the historical diff', async () => {
      const f = await fixture(), native = await commitSnapshot(f)
      await associatePull(f, 109)
      const snapshot = await retainPull(f, native, 109), liveHead = hash('new full-page GitHub HEAD').slice(0, 40)
      httpPulls.set(109, nativePull(snapshot, { headSha: liveHead, state: 'changes_requested' }))
      const before = (await pool.query('SELECT snapshot FROM coding_workspace_snapshots WHERE id=$1', [snapshot.id])).rows
      const request = { ...input(f, reference(snapshot), f.viewer), deps: { ...deps, external: githubDiffProvider(pool, member.id) } }
      const complete = await render<Page>(await readTaskReview(request), f.viewer)
      assert.equal(complete.summary.pr?.headSha, liveHead)
      assert.equal(complete.summary.pr?.state, 'changes_requested')
      assert.equal(complete.summary.files, 9); assert.equal(complete.summary.additions, 42); assert.equal(complete.summary.deletions, 7)
      assert.equal(complete.summary.checks?.sha, liveHead); assert.equal(complete.summary.checks?.failed, 1)
      assert.equal(complete.summary.reviewRef, null); assert.equal(complete.summary.permissions.canSend, false)
      assert.equal(complete.summary.mergeTarget, null); assert.equal(complete.summary.permissions.canMerge, false)
      assert.deepEqual(complete.diff.reviewRef, reference(snapshot)); assert.equal(complete.diff.head, native.revision.headSha)
      assert.equal(complete.diff.source.stale, true)
      assert.deepEqual(summaryCalls.at(-1), { number: 109, userId: member.id })
      assert.deepEqual((await pool.query('SELECT snapshot FROM coding_workspace_snapshots WHERE id=$1', [snapshot.id])).rows, before)
    })

    await t.test('the full-page HTTP route preserves matching-source permissions and withdraws them for a later HEAD or base', async () => {
      const f = await fixture(), native = await commitSnapshot(f)
      await associatePull(f, 110)
      const snapshot = await retainPull(f, native, 110)
      httpPulls.set(110, nativePull(snapshot))
      const freshResponse = await httpPage(f, reference(snapshot))
      assert.equal(freshResponse.status, 200)
      const fresh = await freshResponse.json() as Page
      assert.deepEqual(fresh.summary.reviewRef, reference(snapshot)); assert.equal(fresh.summary.permissions.canSend, true)
      assert.equal(fresh.diff.source.stale, false); assert.equal(fresh.summary.pr?.state, 'approved')
      for (const moved of [{ headSha: hash('full-page push').slice(0, 40) }, { baseSha: hash('full-page retarget').slice(0, 40) }]) {
        httpPulls.set(110, nativePull(snapshot))
        beforeSummary = async () => { httpPulls.set(110, nativePull(snapshot, moved)) }
        try {
          const response = await httpPage(f, reference(snapshot))
          assert.equal(response.status, 200)
          const value = await response.json() as Page
          assert.equal(value.summary.reviewRef, null); assert.equal(value.summary.permissions.canSend, false)
          assert.equal(value.summary.permissions.canMerge, false); assert.equal(value.summary.mergeTarget, null)
          assert.deepEqual(value.diff.reviewRef, reference(snapshot)); assert.equal(value.diff.source.stale, true)
        } finally { beforeSummary = undefined }
      }
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM coding_workspace_pull_states WHERE "snapshotId"=$1', [snapshot.id])).rows[0].count, 0,
        'the live full-page reader no longer writes the old pull-state cache')
    })

    await t.test('explicit historical Run pagination keeps the original diff while reading current GitHub metadata', async () => {
      const f = await fixture(), native = await commitSnapshot(f)
      await associatePull(f, 111)
      const snapshot = await retainPull(f, native, 111)
      httpPulls.set(111, nativePull(snapshot))
      const firstResponse = await httpPage(f, { ...reference(snapshot), limit: 1 })
      assert.equal(firstResponse.status, 200)
      const first = await firstResponse.json() as Page
      assert.ok(first.diff.nextCursor)
      await extraRun(f, owner, 60)
      const newHead = hash('historical PR pushed').slice(0, 40)
      httpPulls.set(111, nativePull(snapshot, { headSha: newHead }))
      const remainingResponse = await httpPage(f, { cursor: first.diff.nextCursor, limit: 100 })
      assert.equal(remainingResponse.status, 200)
      const remaining = await remainingResponse.json() as Page
      assert.deepEqual(remaining.diff.reviewRef, reference(snapshot)); assert.equal(remaining.diff.head, snapshot.revision.headSha)
      assert.deepEqual([...first.diff.files, ...remaining.diff.files].map(file => file.path).sort(), ['alpha.txt', 'beta.txt', 'gamma.txt'])
      assert.equal(remaining.summary.pr?.headSha, newHead); assert.equal(remaining.summary.reviewRef, null)
      assert.equal(remaining.summary.permissions.canSend, false)
    })

    await t.test('a failed full-page GitHub summary cannot return an archived successful response', async () => {
      const f = await fixture(), native = await commitSnapshot(f)
      await associatePull(f, 112)
      const snapshot = await retainPull(f, native, 112)
      httpPulls.set(112, nativePull(snapshot))
      summaryStatus = 503
      try {
        const response = await httpPage(f, reference(snapshot))
        assert.equal(response.status, 502); assert.deepEqual(await response.json(), { error: 'workspace_review_github_unavailable' })
      } finally { summaryStatus = 200 }
      const unsupported = { ...githubDiffProvider(pool, owner.id), pullSummary: undefined }
      await assert.rejects(() => readTaskReview({ ...input(f, reference(snapshot)), deps: { ...deps, external: unsupported } }),
        code('workspace_review_github_unavailable'))
    })

    await t.test('a current full-page capture rejects a newer owner Run after its real GitHub summary read', async () => {
      const f = await fixture(), native = await commitSnapshot(f)
      await associatePull(f, 113)
      const snapshot = await retainPull(f, native, 113)
      httpPulls.set(113, nativePull(snapshot, { files: native.files.length }))
      await captureRoutes(f, native, snapshot)
      beforeSummary = async () => { await extraRun(f, owner, 60) }
      try {
        const response = await httpPage(f, {})
        assert.equal(response.status, 409); assert.deepEqual(await response.json(), { error: 'workspace_snapshot_outdated' })
      } finally { beforeSummary = undefined }
    })

    for (const changed of ['association', 'membership', 'session', 'task-owner', 'repository'] as const) {
      await t.test(`the full-page HTTP route rejects ${changed} changes during GitHub I/O`, async () => {
        const f = await fixture(), native = await commitSnapshot(f)
        await associatePull(f, 114)
        const snapshot = await retainPull(f, native, 114)
        httpPulls.set(114, nativePull(snapshot))
        const reader = changed === 'session' ? { ...member, sessionId: randomUUID() } : member
        if (changed === 'session') await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',
          [reader.sessionId, randomUUID(), reader.id])
        beforeSummary = async () => {
          if (changed === 'association') await associatePull(f, 115)
          if (changed === 'membership') await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [f.where.id, member.id])
          if (changed === 'session') await pool.query('UPDATE "session" SET "expiresAt"=now()-interval \'1 minute\' WHERE id=$1', [reader.sessionId])
          if (changed === 'task-owner') await pool.query('UPDATE issues SET "userId"=$2 WHERE id=$1', [f.taskId, member.id])
          if (changed === 'repository') httpPulls.set(114, nativePull(snapshot, { repositoryId: '999999999' }))
        }
        try {
          const response = await httpPage(f, reference(snapshot), reader)
          assert.equal(response.status, changed === 'association' ? 409 : changed === 'session' ? 401 : changed === 'repository' ? 403 : 404)
          const value = await response.json()
          assert.equal(typeof value.error, 'string'); assert.equal(value.summary, undefined); assert.equal(value.diff, undefined)
        } finally {
          beforeSummary = undefined
          if (changed === 'session') await pool.query('DELETE FROM "session" WHERE id=$1', [reader.sessionId])
        }
      })
    }

    await t.test('summary rendering rejects a different working source selected after the initial read', async () => {
      const f = await fixture(), first = (await localSnapshot(f)).snapshot
      const pending = await readTaskReviewSummary(input(f, {}))
      await writeFile(join(f.worktree, 'alpha.txt'), 'new current working source\n')
      const second = (await localSnapshot(f)).snapshot
      assert.equal(first.revision.headSha, second.revision.headSha); assert.notEqual(first.revision.version, second.revision.version)
      await assert.rejects(() => render<Summary>(pending, f.who), code('workspace_snapshot_outdated'))
      const fresh = await render<Summary>(await readTaskReviewSummary(input(f, {})), f.who)
      assert.deepEqual(fresh.reviewRef, reference(second))
    })

    await t.test('summary rendering rechecks the current owner Task run instead of returning a superseded thread', async () => {
      const f = await fixture(); await localSnapshot(f)
      const pending = await readTaskReviewSummary(input(f, {}))
      assert.equal(pending.context?.scope.identity.runId, f.runId)
      const newer = await extraRun(f, owner, 60)
      assert.notEqual(newer, f.runId)
      await assert.rejects(() => render<Summary>(pending, f.who), code('workspace_snapshot_outdated'))
    })

    await t.test('same HEAD with another working tree is another source version; mixed references are rejected', async () => {
      const f = await fixture(), first = await checkpoint(f)
      await writeFile(join(f.worktree, 'alpha.txt'), 'different alpha version\nstable\n')
      const second = await checkpoint(f)
      assert.equal(first.revision.headSha, second.revision.headSha)
      assert.notEqual(first.revision.version, second.revision.version)
      await assert.rejects(() => selectedTaskReview(deps, f.who, f.taskId,
        { snapshotId: first.id, sourceVersion: second.revision.version }), code('workspace_snapshot_outdated'))
      const original = await file(f, first)
      assert.match(original.file.patch ?? '', /\+after alpha\.txt/)
      assert.doesNotMatch(original.file.patch ?? '', /different alpha version/)
      assert.match((await file(f, second)).file.patch ?? '', /different alpha version/)
    })

    await t.test('opaque file pagination stays on its original snapshot and rejects changed references or board revisions', async () => {
      const f = await fixture(), first = await checkpoint(f), one = await page(f, { ...reference(first), limit: 1 })
      assert.ok(one.diff.nextCursor)
      await writeFile(join(f.worktree, 'alpha.txt'), 'newest alpha\n')
      const second = await checkpoint(f)
      const two = await page(f, { cursor: one.diff.nextCursor, limit: 1 })
      assert.deepEqual(two.diff.reviewRef, reference(first))
      assert.deepEqual(two.diff.files.map(value => value.path), ['beta.txt'])
      await assert.rejects(() => page(f, { ...reference(second), cursor: one.diff.nextCursor }), code('workspace_snapshot_outdated'))
      const forged = JSON.parse(Buffer.from(one.diff.nextCursor, 'base64url').toString('utf8')) as { reviewRef: TaskReviewRef; position: string }
      forged.reviewRef = reference(second)
      await assert.rejects(() => page(f, { cursor: Buffer.from(JSON.stringify(forged)).toString('base64url') }), code('workspace_snapshot_outdated'))
      await assert.rejects(() => page(f, { cursor: one.diff.nextCursor, commit: first.revision.headSha }), code('workspace_invalid_request'))
      await assert.rejects(() => page(f, { commit: first.revision.headSha }), code('workspace_invalid_request'))
      await assert.rejects(() => page(f, { cursor: 'invalid-cursor' }), code('workspace_invalid_request'))
      const scope = await resolveReviewScope(pool, pool, f.who, f.runId, f.repoId)
      await pool.query('UPDATE coding_workspace_review_boards SET revision=revision+1 WHERE id=$1', [scope.boardId])
      await assert.rejects(() => page(f, { cursor: one.diff.nextCursor }), code('workspace_review_conflict'))
    })

    await t.test('inline sent comments use accepted agent batches, excluding mutable board, drafts and GitHub delivery', async () => {
      const f = await fixture(), snapshot = await checkpoint(f), selectedAnchor = await anchor(f, snapshot)
      const sent = { id: randomUUID(), anchor: selectedAnchor, body: '冻结发送内容：keep both sides intact.' }
      await batch(f, snapshot, [sent], { at: '2026-11-08T10:00:00Z' })
      await batch(f, snapshot, [{ ...sent, body: 'Later delivery does not rewrite the first send.' }], { at: '2026-11-08T10:01:00Z' })
      await batch(f, snapshot, [{ id: randomUUID(), anchor: selectedAnchor, body: 'Prepared only' }], { state: 'prepared' })
      await batch(f, snapshot, [{ id: randomUUID(), anchor: selectedAnchor, body: 'Uncertain only' }], { state: 'uncertain' })
      await batch(f, snapshot, [{ id: randomUUID(), anchor: selectedAnchor, body: 'Native GitHub only' }], { destination: 'github' })
      const scope = await resolveReviewScope(pool, pool, f.who, f.runId, f.repoId)
      for (const [id, body, draft] of [[sent.id, 'Mutable body after send', false],
        [randomUUID(), 'Public board but never sent', false], [randomUUID(), 'Private draft', true]] as const)
        await pool.query('INSERT INTO coding_workspace_review_comments(id,"threadId","boardId","snapshotId","userId",anchor,body,draft) VALUES($1,$1,$2,$3,$4,$5,$6,$7)',
          [id, scope.boardId, snapshot.id, owner.id, selectedAnchor, body, draft])
      const value = await file(f, snapshot, 'alpha.txt', f.viewer)
      assert.equal(value.file.comments, 1); assert.equal(value.comments.length, 1)
      assert.deepEqual(value.comments[0], { id: sent.id, path: 'alpha.txt', line: 1, side: 'new', body: sent.body,
        author: owner.id, sentAt: '2026-11-08T10:00:00.000Z' })
      assert.equal((await page(f, reference(snapshot), f.viewer)).diff.files[0]!.comments, 1)
      await writeFile(join(f.worktree, 'alpha.txt'), 'another snapshot\n')
      const newer = await checkpoint(f)
      assert.deepEqual((await file(f, newer)).comments, [])
    })

    await t.test('sent-comment pagination is bounded, exact-source and exact-path with no missing or repeated records', async () => {
      const f = await fixture(), snapshot = await checkpoint(f), selectedAnchor = await anchor(f, snapshot)
      const comments = Array.from({ length: 101 }, (_, index) => ({ id: randomUUID(), anchor: selectedAnchor, body: 'Sent item ' + index }))
      for (let position = 0; position < comments.length; position += 40) await batch(f, snapshot, comments.slice(position, position + 40))
      const first = await file(f, snapshot)
      assert.equal(first.comments.length, 100); assert.equal(first.file.comments, 101); assert.ok(first.nextCommentsCursor)
      const last = await file(f, snapshot, 'alpha.txt', f.who, first.nextCommentsCursor)
      assert.equal(last.comments.length, 1); assert.equal(last.nextCommentsCursor, undefined)
      assert.deepEqual(new Set([...first.comments, ...last.comments].map(value => value.id)), new Set(comments.map(value => value.id)))
      await assert.rejects(() => file(f, snapshot, 'beta.txt', f.who, first.nextCommentsCursor), code('workspace_snapshot_outdated'))
      await writeFile(join(f.worktree, 'alpha.txt'), 'another comment source\n')
      const newer = await checkpoint(f)
      await assert.rejects(() => file(f, newer, 'alpha.txt', f.who, first.nextCommentsCursor), code('workspace_snapshot_outdated'))
    })

    await t.test('lazy manifest zeroes remain unknown counts rather than a fabricated empty diff', async () => {
      const f = await fixture(); await checkpoint(f)
      const request = { kind: 'diff_snapshot' as const, source: 'working' as const }
      const command: WorkspaceReadCommand = { id: randomUUID(), identity: f.identity, request,
        expiresAt: new Date(Date.now() + 15_000).toISOString() }
      const mask = await secretMaskerFor({ workspaceId: f.where.id, ownerId: owner.id })
      const receipt = workspaceReadReceipt.parse(await readWorkspaceDiffReceipt(command, f.entry, f.repository))
      const result = validateDiffReceipt(request, receipt, mask)
      assert.ok(result?.ok && result.kind === 'diff_snapshot')
      const snapshot = await withReviewTransaction(pool, pool, f.who, f.runId, f.repoId,
        (tx, scope) => retainDiffSnapshot(tx, scope, { revision: result.revision, files: result.files }, mask), { live: f.identity })
      const value = await page(f, reference(snapshot))
      assert.equal(value.summary.files, 3); assert.equal(value.summary.countsKnown, false)
      assert.equal(value.summary.additions, null); assert.equal(value.summary.deletions, null)
      assert.equal(value.diff.availability, 'available'); assert.equal(value.diff.empty, false)
      for (const entry of value.diff.files) {
        assert.equal(entry.additions, null); assert.equal(entry.deletions, null)
        assert.equal(entry.countsKnown, false); assert.equal(entry.format, 'unloaded')
      }
    })

    await t.test('membership revocation between source read and rendering prevents returning retained content', async () => {
      const f = await fixture(), snapshot = await checkpoint(f)
      const pending = await readTaskReviewFile(input(f, { ...reference(snapshot), path: 'alpha.txt' }, f.viewer))
      assert.ok(pending.context)
      await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [f.where.id, member.id])
      await assert.rejects(() => render<File>(pending, f.viewer), code('workspace_not_found'))
    })

    await t.test('native check reads keep real HTTP, authentication and PostgreSQL authority without archive evidence', async nt => {
      const { saveGitHubConnection } = await import('../../github/connection')
      const { GET: checksHttp } = await import('../../../app/api/tasks/[taskId]/review/checks/route')
      const { createRequestScope, runRequestScope } = await import('../../../apps/api/src/context')
      const { sealSecret, userSecretAad } = await import('../../secrets/crypto')
      const { freezeAttachedReviewChecks } = await import('./checks')
      const { reviewMasks } = await import('../diff/batch-store')
      const realFetch = globalThis.fetch, repositoryId = '61393725', fullName = 'mikka-fixtures/task-review'
      const tokens = new Map<string, { userId: string; githubAccountId: string }>()
      async function connect(person: User) {
        const token = 'native-check-fixture-' + randomUUID(), githubAccountId = person.id === owner.id ? '2000' : '2001'
        tokens.set(token, { userId: person.id, githubAccountId })
        await saveGitHubConnection(person.id, { githubAccountId, githubLogin: 'native-check-fixture' },
          { access_token: token, expires_in: 3600 })
      }
      await connect(owner); await connect(member)
      let selected: { head: string; base: string; number: number } | undefined
      let afterChecks: (() => Promise<void>) | undefined, activeSessionId: string | undefined
      let mode: 'complete' | 'upstream' | 'incomplete' = 'complete', name = 'Build', excerpt = 'Compiler refused the source.'
      let logUrl = `https://github.com/${fullName}/runs/91`
      const githubHttp = await startGitHubAccessHttp({
        getUser: req => {
          const token = tokens.get(String(req.headers.authorization).replace(/^Bearer /, ''))
          return token ? { id: token.githubAccountId, login: 'native-check-fixture' } : null
        },
        getRepositories: () => [{ id: Number(repositoryId), full_name: fullName, private: true }],
        onRequest: async (url, req) => {
          if (!selected) return
          const root = '/repos/' + fullName, commit = root + '/commits/' + selected.head
          if (req.method === 'GET' && url.pathname === root + '/pulls/' + selected.number)
            return Response.json({ number: selected.number, html_url: `https://github.com/${fullName}/pull/${selected.number}`,
              state: 'open', merged: false, changed_files: 1, head: { sha: selected.head },
              base: { sha: selected.base, repo: { id: repositoryId, full_name: fullName } } })
          if (req.method === 'GET' && url.pathname === commit + '/check-suites') return Response.json({ total_count: 1 })
          if (req.method === 'GET' && url.pathname === commit + '/check-runs') {
            if (mode === 'upstream') return Response.json({ message: 'Synthetic provider failure' }, { status: 503 })
            return Response.json({ total_count: mode === 'incomplete' ? 2 : 1, check_runs: [{
              id: 91, head_sha: selected.head, name, status: 'completed', conclusion: 'failure',
              completed_at: '2026-11-28T12:00:00Z', html_url: logUrl,
              output: { title: 'Build failed', summary: excerpt, text: null },
            }] })
          }
          if (req.method === 'GET' && url.pathname === commit + '/status') {
            const response = Response.json({ sha: selected.head,
              repository: { id: repositoryId, full_name: fullName }, total_count: 0, statuses: [] })
            const change = afterChecks; afterChecks = undefined; await change?.()
            return response
          }
        },
      })
      nt.mock.method(globalThis, 'fetch', githubHttp.routeFetch(realFetch))
      const errors: unknown[] = []
      const server = createServer(async (incoming, outgoing) => {
        try {
          const path = new URL(incoming.url!, 'http://127.0.0.1:3199'), match = /^\/api\/tasks\/([^/]+)\/review\/checks$/.exec(path.pathname)
          assert.ok(match)
          const headers = new Headers()
          for (const [key, value] of Object.entries(incoming.headers)) if (value !== undefined)
            headers.set(key, Array.isArray(value) ? value.join(',') : value)
          const request = new Request(path, { headers })
          const response = await runRequestScope(createRequestScope(request), () => checksHttp(request,
            { params: Promise.resolve({ taskId: match[1]! }) }))
          assert.equal(response.headers.get('cache-control'), 'private, no-store')
          outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(await response.text())
        } catch (error) { errors.push(error); outgoing.writeHead(500); outgoing.end() }
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      nt.after(async () => {
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        await githubHttp.close(); assert.deepEqual(errors, [])
      })
      const address = server.address(); assert.ok(address && typeof address !== 'string')
      const port = address.port
      async function read(f: Fixture, query: Record<string, string> | URLSearchParams, person = member) {
        const sessionId = randomUUID(), token = randomUUID()
        await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',
          [sessionId, token, person.id])
        activeSessionId = sessionId
        const target = new URL(`/api/tasks/${f.taskId}/review/checks`, 'http://127.0.0.1:' + port)
        for (const [key, value] of new URLSearchParams(query)) target.searchParams.append(key, value)
        try {
          const response = await realFetch(target, { headers: { authorization: 'Bearer ' + token, 'x-mikka-workspace-id': f.where.id } })
          return { status: response.status, body: await response.json() }
        } finally {
          activeSessionId = undefined
          await pool.query('DELETE FROM "session" WHERE id=$1', [sessionId])
        }
      }
      async function current() {
        const f = await fixture(); await associatePull(f, 7)
        selected = { head: 'c'.repeat(40), base: f.baseSha, number: 7 }
        const nativeRef = { runId: f.runId, repoId: f.repoId, repositoryId, number: selected.number, baseSha: selected.base, headSha: selected.head }
        return { f, nativeRef, query: { nativeRef: JSON.stringify(nativeRef) } }
      }
      async function secret(person: User, value: string) {
        const row = { id: randomUUID(), userId: person.id, name: 'NATIVE_CHECK_' + randomUUID().replaceAll('-', ''), kind: 'secret' }
        const sealed = sealSecret(value, userSecretAad(row))
        await pool.query('INSERT INTO user_secrets(id,"userId",name,kind,ciphertext,iv,"keyVersion") VALUES($1,$2,$3,$4,$5,$6,$7)',
          [row.id, row.userId, row.name, row.kind, sealed.ciphertext, sealed.iv, sealed.keyVersion])
        return row.id
      }
      await nt.test('a current teammate can read complete checks without creating or locating a PR snapshot', async () => {
        const { f, nativeRef, query } = await current()
        const response = await read(f, query)
        assert.equal(response.status, 200)
        assert.deepEqual(response.body.nativeRef, nativeRef); assert.equal(response.body.readOnly, true)
        assert.equal(response.body.state, 'complete'); assert.equal(response.body.counts.failed, 1)
        assert.equal(response.body.checks[0].nativeId, '91'); assert.equal(response.body.checks[0].status, 'failed')
        assert.equal((await pool.query('SELECT 1 FROM coding_workspace_snapshots WHERE "runId"=$1', [f.runId])).rowCount, 0)
        assert.equal((await pool.query('SELECT 1 FROM coding_workspace_check_observations WHERE "workspaceId"=$1', [f.where.id])).rowCount, 0)
        const token = githubHttp.requests.filter(request => request.pathname.endsWith('/check-runs')).at(-1)?.headers.authorization
        assert.equal(tokens.get(String(token).replace(/^Bearer /, ''))?.userId, member.id)
        assert.match(response.body.checks[0].id, /^github-native-check:/)
        const snapshot = await checkpoint(f), scope = await resolveReviewScope(pool, pool, f.viewer, f.runId, f.repoId)
        await assert.rejects(() => freezeAttachedReviewChecks(pool, f.viewer, scope, snapshot,
          [response.body.checks[0].id], []), code('workspace_invalid_request'))
        const ownerResponse = await read(f, query, owner)
        assert.equal(ownerResponse.status, 200)
        assert.equal(ownerResponse.body.fingerprint, response.body.fingerprint)
      })

      await nt.test('native query contracts reject malformed, mixed, duplicate and unknown fields before provider I/O', async () => {
        const { f, query } = await current(), count = githubHttp.requests.length
        const values = [{ nativeRef: '{' }, { nativeRef: 'x'.repeat(2049) }, { ...query, snapshotId: randomUUID(), sourceVersion: 'a'.repeat(64) },
          { ...query, unknown: 'true' }, new URLSearchParams([['nativeRef', query.nativeRef], ['nativeRef', query.nativeRef]])]
        for (const value of values) assert.equal((await read(f, value)).status, 400)
        assert.equal(githubHttp.requests.length, count)
      })

      await nt.test('native locators never substitute another Run, repository, PR, HEAD or base', async () => {
        const { f, nativeRef, query } = await current()
        for (const [change, status] of [[{ runId: randomUUID() }, 409], [{ repoId: randomUUID() }, 409],
          [{ number: 8 }, 409], [{ headSha: 'd'.repeat(40) }, 409], [{ baseSha: 'e'.repeat(40) }, 409], [{ repositoryId: '99' }, 403]] as const) {
          const response = await read(f, { nativeRef: JSON.stringify({ ...nativeRef, ...change }) })
          assert.equal(response.status, status); assert.equal(response.body.checks, undefined)
        }
        assert.equal((await read(f, query, outsider)).status, 404)
      })

      for (const provider of ['upstream', 'incomplete'] as const) await nt.test(`native ${provider} failure cannot return empty success`, async () => {
        const { f, query } = await current(); mode = provider
        try {
          const response = await read(f, query)
          assert.equal(response.status, 502); assert.equal(response.body.checks, undefined)
        } finally { mode = 'complete' }
      })

      for (const changed of ['head', 'base', 'association', 'current-run', 'membership', 'session', 'task-owner', 'credential', 'mask-policy'] as const)
        await nt.test(`native HTTP checks reject ${changed} changes while GitHub is being read`, async () => {
          const { f, query } = await current(); let secretId: string | undefined
          afterChecks = async () => {
            if (changed === 'head') selected!.head = 'd'.repeat(40)
            if (changed === 'base') selected!.base = 'e'.repeat(40)
            if (changed === 'association') await associatePull(f, 8)
            if (changed === 'current-run') await extraRun(f, owner, 60)
            if (changed === 'membership') await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [f.where.id, member.id])
            if (changed === 'session') await pool.query('UPDATE "session" SET "expiresAt"=now()-interval \'1 minute\' WHERE id=$1', [activeSessionId])
            if (changed === 'task-owner') await pool.query('UPDATE issues SET "userId"=$2 WHERE id=$1', [f.taskId, member.id])
            if (changed === 'credential') await pool.query('DELETE FROM github_connections WHERE "userId"=$1', [member.id])
            if (changed === 'mask-policy') secretId = await secret(member, 'late-native-mask-' + randomUUID())
          }
          try {
            const response = await read(f, query)
            assert.equal(response.status, changed === 'session' ? 401 : changed === 'credential' ? 403
              : ['membership', 'task-owner', 'mask-policy'].includes(changed) ? 404 : 409)
            assert.equal(response.body.checks, undefined); assert.equal(typeof response.body.error, 'string')
          } finally {
            afterChecks = undefined
            if (secretId) await pool.query('DELETE FROM user_secrets WHERE id=$1', [secretId])
            if (changed === 'credential') await connect(member)
          }
        })

      await nt.test('real encrypted owner and viewer secrets are masked before truncation and foreign log links are omitted', async () => {
        const { f, query } = await current(), ownerValue = 'native-owner-secret-' + randomUUID(), viewerValue = 'native-viewer-secret-' + randomUUID()
        const ids = [await secret(owner, ownerValue), await secret(member, viewerValue)]
        name = 'Build ' + ownerValue; excerpt = viewerValue + '\n' + 'x'.repeat(2200) + ownerValue
        logUrl = 'https://untrusted.invalid/run/91'
        try {
          const response = await read(f, query)
          assert.equal(response.status, 200)
          const encoded = JSON.stringify(response.body), check = response.body.checks[0]
          assert.equal(encoded.includes(ownerValue), false); assert.equal(encoded.includes(viewerValue), false)
          assert.equal(check.logExcerpt.length, 2000); assert.equal(check.logTruncated, true); assert.equal(check.logUrl, undefined)
          const scope = await resolveReviewScope(pool, pool, f.viewer, f.runId, f.repoId), masks = await reviewMasks(f.viewer, scope)
          assert.ok(masks.every(mask => mask.sourcePolicy))
          assert.equal((await pool.query('SELECT 1 FROM coding_workspace_check_observations WHERE "workspaceId"=$1', [f.where.id])).rowCount, 0)
        } finally {
          await pool.query('DELETE FROM user_secrets WHERE id=ANY($1::uuid[])', [ids])
          name = 'Build'; excerpt = 'Compiler refused the source.'; logUrl = `https://github.com/${fullName}/runs/91`
        }
      })
    })
  } finally {
    await githubHttp.close()
    mock.restoreAll()
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
    await dropTestDatabase(admin, database, pool, appPool, workspacePool)
    await admin.end()
    await rm(directory, { recursive: true, force: true })
  }
})

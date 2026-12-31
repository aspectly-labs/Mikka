import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { mock, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool, type PoolClient } from 'pg'
import { observePoolCommits } from '../../db/commit-effects'
import { z } from 'zod'
import { deviceClaimSchema } from '@mikka/protocol'
import { remoteKey } from '@mikka/protocol/repository'
import { CodingWorkspaceError, workspaceReadReceipt, type RunWorktreeIdentity, type WorkspaceReadCommand } from '@mikka/protocol/coding-workspace'
import { checkpointReviewEvidence, reviewBatchReceipt, taskReviewNativeRef, WorkspaceReviewError, type DiffFilePatch, type DiffSnapshot,
  type ReviewBatchReceipt, type TaskNativeReviewSubmission, type TaskReviewNativeRef, type TaskReviewRef, type TaskReviewSubmission } from '@mikka/protocol/coding-workspace-review'
import { takeCheckpoint } from '@mikka/daemon/checkpoint'
import { readWorkspaceDiffReceipt } from '@mikka/daemon/coding-workspace-diff'
import type { JournalEntry } from '@mikka/daemon/journal'
import { orderMigrations } from '../../../scripts/migration-order.mjs'
import { disposableDatabase, E2E_DB_RULE } from '../../../tests/helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from '../../../tests/support/drop-test-database'
import { startGitHubAccessHttp } from '../../../tests/fakes/github-access-http.mjs'
import { admitRepositoryTask } from '../../repository-admission'
import type { ReviewActor } from '../diff/authority'
import type { ReviewBatchRow } from '../diff/batch-store'
import type { TaskReviewHttpInput } from './http'

const url = process.env.E2E_DATABASE_URL
if (url) assert.ok(disposableDatabase(process.env, url), E2E_DB_RULE)
else if (process.env.REQUIRE_DB === '1') assert.fail('REQUIRE_DB=1 needs an isolated E2E_DATABASE_URL')
const execute = promisify(execFile)
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const code = (expected: string) => (error: unknown) =>
  (error instanceof CodingWorkspaceError || error instanceof WorkspaceReviewError) && error.code === expected
const sqlFault = (error: unknown) => error !== null && typeof error === 'object'
  && 'code' in error && error.code === 'P0001' && 'message' in error && error.message === 'task_send_prepare_fixture'
const fullName = 'mikka-fixtures/task-review-send', remote = `https://github.com/${fullName}.git`, repositoryKey = remoteKey(remote)
const repositoryId = '61393725', pullNumber = 7, apiPath = '/repos/' + fullName
const pullUrl = `https://github.com/${fullName}/pull/${pullNumber}`, reviewId = '9007199254741001'
const reference = (snapshot: DiffSnapshot): TaskReviewRef => ({ snapshotId: snapshot.id, sourceVersion: snapshot.revision.version })
type SendProjection = { submissionId: string; reviewRef: TaskReviewRef; state: 'sent' | 'pending' | 'partial' | 'rejected' | 'blocked';
  agent: ReviewBatchReceipt; github: ReviewBatchReceipt | null; messageId?: string; attempt?: number; error?: string; reason?: string }
type Plan = { version: 1; id: string; submissionDigest: string;
  agent: { batchId: string; requestId: string; expectedRevision: number };
  github?: { batchId: string; requestId: string; expectedRevision: number } }

/** Real PG17 migrations, authority/session/membership, linked Git worktrees,
 * checkpoint/full-source proofs, frozen plans, operation ledger and inbox.
 * Only upstream credential acquisition, GitHub HTTP and daemon transport are
 * controlled. The daemon transport still runs the actual Git reader and full
 * receipt validator; provider responses are fixtures, not external E2E. */
test('Task review send composes real transactional deliveries on PostgreSQL 17', { skip: !url, timeout: 240_000 }, async t => {
  const admin = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 5000 })
  const database = 'task_review_send_' + randomUUID().replaceAll('-', '') + '_e2e'
  const version = Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num)
  assert.ok(version >= 170000 && version < 180000, 'Task review send acceptance requires PostgreSQL 17')
  await createTestDatabase(admin, database, 'template0')
  const target = new URL(url!); target.pathname = '/' + database
  const pool = new Pool({ connectionString: target.toString(), max: 16, connectionTimeoutMillis: 5000 })
  observePoolCommits(pool)
  const directory = await mkdtemp(join(tmpdir(), 'mikka-task-send-db-'))
  const environment = { MIKKA_DATABASE_URL: target.toString(), DATABASE_URL: target.toString(), ORVILO_DATABASE_URL: target.toString(),
    E2E_DATABASE_URL: target.toString(), BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    BETTER_AUTH_URL: 'http://127.0.0.1:3199', WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'),
    GITHUB_APP_ID: '4840908', GITHUB_CLIENT_ID: 'fixture-client', GITHUB_CLIENT_SECRET: 'fixture-client-secret' }
  const previous = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]))
  Object.assign(process.env, environment)
  let appPool: Pool | undefined, workspacePool: Pool | undefined
  const tokens = new Map<string, { token: string; githubAccountId: string; expiresAt: Date }>()
  const realFetch = globalThis.fetch
  const githubHttp = await startGitHubAccessHttp({
    installationId: 1,
    getUser: req => {
      const credential = [...tokens.values()].find(value => `Bearer ${value.token}` === req.headers.authorization)
      return credential ? { id: credential.githubAccountId, login: 'task-send-fixture' } : null
    },
    getRepositories: () => [{ id: Number(repositoryId), full_name: fullName, private: true }],
  })
  const routedAuth = githubHttp.routeFetch(realFetch)
  try {
    const migrations = new URL('../../../drizzle/', import.meta.url)
    for (const name of orderMigrations((await readdir(migrations)).filter(name => name.endsWith('.sql'))))
      await pool.query(await readFile(new URL(name, migrations), 'utf8'))
    const { createRequestScope, currentRequestScope, runRequestScope } = await import('../../../apps/api/src/context')
    const requestHeaders = await import('@/lib/server-runtime/headers')
    const next = await import('@/lib/server-runtime/server')
    mock.module('@/lib/server-runtime/server', { namedExports: { ...next, after() {} } })
    mock.module('@/lib/server-runtime/headers', { namedExports: {
      headers: async () => currentRequestScope() ? requestHeaders.headers() : new Headers(),
      cookies: async () => currentRequestScope() ? requestHeaders.cookies() : ({
      get: () => undefined, getAll: () => [], has: () => false, set() {}, delete() {},
    }) } })
    mock.module('@/lib/intl/i18n-server', { namedExports: { getLocale: async () => 'en',
      getTranslations: async () => Object.assign((key: string) => key, { has: () => true }) } })
    const { resolveRunWorktree } = await import('../identity')
    const { validateWorkspaceReceipt } = await import('../receipt')
    const { secretMaskerFor } = await import('../../secrets/runtime')
    const requests = await import('../requests')
    type Source = { identity: RunWorktreeIdentity; entry: JournalEntry; repository: string; reads: number; afterRead?: () => Promise<void> }
    const sources = new Map<string, Source>()
    const upstream: typeof requests.requestWorkspaceRead = async (database, membership, actor, runId, repoId, request, signal) => {
      signal?.throwIfAborted()
      assert.equal(request.kind, 'diff_snapshot', 'only the actual Agent source preflight needs daemon I/O')
      const source = sources.get(runId)
      assert.ok(source, 'never follow a caller-selected replacement Run')
      const current = await resolveRunWorktree(database, membership, actor, runId, repoId)
      assert.equal(current.identity.bindingId, source.identity.bindingId)
      const command: WorkspaceReadCommand = { id: randomUUID(), identity: current.identity, request,
        expiresAt: new Date(Date.now() + 15_000).toISOString() }
      const receipt = workspaceReadReceipt.parse(await readWorkspaceDiffReceipt(command, source.entry, source.repository))
      const mask = await secretMaskerFor({ workspaceId: actor.workspaceId, ownerId: actor.userId })
      const result = validateWorkspaceReceipt(request, current.identity, receipt, mask)
      assert.ok(result, 'the actual daemon identity, Git manifest and proof validator must succeed')
      source.reads++
      await source.afterRead?.()
      signal?.throwIfAborted()
      return result
    }
    mock.module(new URL('../requests.ts', import.meta.url).href, { namedExports: { ...requests, requestWorkspaceRead: upstream } })
    const { saveGitHubConnection } = await import('../../github/connection')
    const { ensureReviewScope } = await import('../diff/service')
    const { withReviewTransaction } = await import('../diff/authority')
    const { prepareCheckpointReview, retainCheckpointReview } = await import('../diff/checkpoint')
    const { readDiffSnapshot, retainDiffSnapshot, manifestRevision } = await import('../diff/store')
    const { buildGitHubManifest } = await import('../diff/github-manifest')
    const { buildGitHubFilePatch } = await import('../diff/github-patch')
    const { gitBlobHash } = await import('../diff/patch')
    const { associatedGitHubPull, githubDiffProvider } = await import('../diff/github')
    const { factoryRuntimeForBot } = await import('../../factory/runtime')
    const { factoryBinding } = await import('../../factory/contract')
    const { authorizeBlueprintWorker } = await import('../../factory/blueprint-authority')
    const { sendTaskReview } = await import('./send')
    const { TaskReviewDenied } = await import('./http')
    const { POST: sendHttp } = await import('../../../app/api/tasks/[taskId]/review/send/route')
    const { GET: readHttp } = await import('../../../app/api/tasks/[taskId]/review/route')
    const { createThread } = await import('../../threads/store')
    const postSend = async (taskId: string, body: unknown) => {
      const response = await fetch(`/api/tasks/${taskId}/review/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: response.status, body: await response.json() as SendProjection }
    }
    const db = drizzle(pool)
    appPool = (await import('../../db')).pool; workspacePool = (await import('../../workspace-db')).workspacePool
    const git = async (cwd: string, ...args: string[]) => (await execute('git', ['-C', cwd,
      '-c', 'user.name=Task send fixture', '-c', 'user.email=task-send@example.invalid',
      '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args])).stdout.trim()
    async function user() {
      const id = 'task-send-' + randomUUID(), sessionId = randomUUID()
      await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now())',
        [id, id + '@example.invalid'])
      await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())',
        [sessionId, randomUUID(), id])
      return { id, sessionId }
    }
    type User = Awaited<ReturnType<typeof user>>
    const actor = (person: User, workspaceId: string): ReviewActor => ({ userId: person.id, workspaceId,
      credential: { kind: 'session', id: person.sessionId } })
    async function fixture(context: TestContext, options: { pr?: boolean; http?: boolean; native?: boolean; nativeComplex?: boolean } = {}) {
      const hasPull = options.pr || options.native
      const owner = await user(), member = await user(), workspaceId = randomUUID(), teamId = randomUUID()
      await pool.query('INSERT INTO mikka_workspaces(id,"userId",name) VALUES($1,$2,\'Task send fixture\')', [workspaceId, owner.id])
      for (const person of [owner, member]) await pool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status)
        VALUES($1,$2,$2,$3,$4,'active')`, [workspaceId, person.id, person.id + '@example.invalid', person === owner ? 'admin' : 'member'])
      await pool.query('INSERT INTO mikka_teams(id,"workspaceId","userId",name,identifier) VALUES($1,$2,$3,\'Task send fixture\',$4)',
        [teamId, workspaceId, owner.id, 'S' + randomUUID().replaceAll('-', '').slice(0, 7).toUpperCase()])
      await pool.query('INSERT INTO mikka_team_members("teamId","userId",role) VALUES($1,$2,\'owner\')', [teamId, owner.id])
      const who = actor(owner, workspaceId), viewer = actor(member, workspaceId), taskId = randomUUID(), runId = randomUUID(), repoId = randomUUID(),
        deviceId = randomUUID(), tokenId = randomUUID(), agentId = randomUUID(), botId = randomUUID()
      const repository = join(directory, runId, 'repository'), worktree = join(directory, runId, 'checkout'), branch = 'mikka/task-send-1'
      await mkdir(repository, { recursive: true })
      await git(repository, 'init', '--initial-branch=main'); await git(repository, 'config', 'core.autocrlf', 'false')
      await git(repository, 'remote', 'add', 'origin', remote)
      const files: { path: string; previousPath: string | null; status: 'modified' | 'renamed' | 'removed'; before: Buffer; after: Buffer | null; patch: string }[] =
        ['alpha.txt', 'beta.txt'].map(path => ({ path, previousPath: null, status: 'modified', before: Buffer.from('before ' + path + '\nstable\n'),
          after: Buffer.from('after ' + path + '\nstable\n'), patch: `@@ -1,2 +1,2 @@\n-before ${path}\n+after ${path}\n stable\n` }))
      if (options.nativeComplex) files.push(
        { path: 'renamed.txt', previousPath: 'before-name.txt', status: 'renamed', before: Buffer.from('before rename\nstable stable stable stable stable\n'),
          after: Buffer.from('after rename\nstable stable stable stable stable\n'), patch: '@@ -1,2 +1,2 @@\n-before rename\n+after rename\n stable stable stable stable stable\n' },
        { path: 'deleted.txt', previousPath: null, status: 'removed', before: Buffer.from('deleted\n'), after: null, patch: '@@ -1 +0,0 @@\n-deleted\n' },
        { path: 'eof.txt', previousPath: null, status: 'modified', before: Buffer.from('before eof'), after: Buffer.from('after eof'),
          patch: '@@ -1 +1 @@\n-before eof\n\\ No newline at end of file\n+after eof\n\\ No newline at end of file\n' })
      for (const file of files) await writeFile(join(repository, file.previousPath ?? file.path), file.before)
      await git(repository, 'add', '--all'); await git(repository, 'commit', '-qm', 'task send base')
      await git(repository, 'worktree', 'add', '-q', '-b', branch, worktree, 'HEAD')
      const baseSha = await git(worktree, 'rev-parse', 'HEAD')
      for (const file of files) {
        if (file.previousPath) await git(worktree, 'mv', file.previousPath, file.path)
        if (file.after) await writeFile(join(worktree, file.path), file.after)
        else await rm(join(worktree, file.path))
      }
      if (hasPull) { await git(worktree, 'add', '--all'); await git(worktree, 'commit', '-qm', 'task send PR head') }
      const headSha = await git(worktree, 'rev-parse', 'HEAD')
      const baseTree = await git(worktree, 'rev-parse', baseSha + '^{tree}'), headTree = await git(worktree, 'rev-parse', headSha + '^{tree}')
      let targetBaseSha = baseSha
      if (options.nativeComplex) {
        await writeFile(join(repository, 'target-only.txt'), 'Unrelated target branch advancement.\n')
        await git(repository, 'add', '--all'); await git(repository, 'commit', '-qm', 'Independent target tip')
        targetBaseSha = await git(repository, 'rev-parse', 'HEAD')
        assert.notEqual(targetBaseSha, baseSha); assert.equal(await git(worktree, 'merge-base', targetBaseSha, headSha), baseSha)
      }
      await pool.query(`INSERT INTO issues(id,"userId","workspaceId",title,content,status,priority,scope,"ownershipState")
        VALUES($1,$2,$3,'Task send','{"type":"doc","content":[]}','doing','normal','workspace','bound')`, [taskId, owner.id, workspaceId])
      await pool.query('INSERT INTO mikka_team_issues("issueId","teamId","workspaceId","userId") VALUES($1,$2,$3,$4)', [taskId, teamId, workspaceId, owner.id])
      await pool.query('INSERT INTO bots(id,"workspaceId","ownerId",name) VALUES($1,$2,$3,\'Task send fixture\')', [botId, workspaceId, owner.id])
      await pool.query('INSERT INTO devices(id,"ownerId",name,kind) VALUES($1,$2,\'Task send fixture\',\'local\')', [deviceId, owner.id])
      await pool.query('INSERT INTO agents(id,"userId",name,harness,"deviceId") VALUES($1,$2,$3,\'codex\',$4)',
        [agentId, owner.id, 'Task send ' + runId, deviceId])
      await pool.query('INSERT INTO device_repos(id,"userId","deviceId","repoPath","remoteUrl") VALUES($1,$2,$3,$4,$5)',
        [repoId, owner.id, deviceId, repositoryKey, remote])
      await pool.query(`INSERT INTO device_tokens(id,"userId","tokenHash","expiresAt","boundDeviceId","boundWorkspaceId")
        VALUES($1,$2,$3,now()+interval '1 hour',$4,$5)`, [tokenId, owner.id, digest(randomUUID()), deviceId, workspaceId])
      const admission = admitRepositoryTask({ userId: owner.id, issueId: taskId, deviceId, agentId, remoteKey: repositoryKey,
        remoteUrl: remote, targetBranch: branch, workspaceId, now: new Date() })
      assert.ok(admission)
      const store = factoryRuntimeForBot(botId).store, sourceEventId = randomUUID()
      await pool.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload)
        VALUES($1::uuid,$2,$3,$4,'user_message',$1::text,'{"text":"Implement the original task."}')`,
      [sourceEventId, owner.id, botId, taskId])
      const { task } = await store.route(owner.id, { issueId: taskId, sourceEventId, eventId: randomUUID(),
        needsSpec: false, rationale: 'Implement the reviewed repository change.' })
      assert.equal(task.stage, 'execute')
      const { id: threadId } = await createThread(db, { workspaceId, ownerId: owner.id, issueId: taskId })
      await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","botId","agentId","deviceId","deviceRepoId","deviceTokenId",
        status,"worktreePath","leaseExpiresAt","agentDefinition",prompt,kind,thread_id,"workspaceId")
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'running',$9,now()+interval '10 minutes',$10,'Implement the original task.','implement',$11,$12)`,
      [runId, owner.id, taskId, botId, agentId, deviceId, repoId, tokenId, worktree,
        { executionIdentity: { workspaceId }, repositoryAdmission: admission }, threadId, workspaceId])
      const bound = await store.apply(owner.id, factoryBinding(task), randomUUID(), { action: 'bind_run', runId })
      // The PR and the live execution must identify the same repository candidate.
      if (hasPull) await store.apply(owner.id, factoryBinding(bound.task), randomUUID(), { action: 'candidate', runId,
        candidate: { sha: headSha, repository: remote, environment: `device:${deviceId}`, scope: `issue:${taskId}` } })
      const blueprint = await authorizeBlueprintWorker(pool, { userId: owner.id, workspaceId, deviceId, runId })
      assert.ok(blueprint)
      assert.equal(blueprint.taskId, task.id); assert.equal(blueprint.attemptId, task.attemptId); assert.equal(blueprint.stage, 'execute')
      const identity = (await resolveRunWorktree(pool, pool, who, runId, repoId)).identity
      const entry: JournalEntry = { assignment: deviceClaimSchema.parse({ runId, threadId, issueId: taskId, repoId, deviceId, blueprint,
        modelCredential: { kind: 'provider', protocol: 'openai', baseUrl: 'https://fixture.invalid/api/model-gateway/openai/v1', key: 'mkg_' + 'a'.repeat(43) },
        remoteUrl: remote, baseBranch: 'main', harness: 'codex', prompt: 'Implement the original task.', kind: 'implement' }),
      state: 'running', sessionId: null, worktree, baseCommit: baseSha, lastSeq: 0, error: null, updatedAt: new Date().toISOString() }
      const source: Source = { identity, entry, repository, reads: 0 }; sources.set(runId, source)
      const deps = { database: pool, membership: pool }, scope = await ensureReviewScope(deps, who, runId, repoId)
      const mask = await secretMaskerFor({ workspaceId, ownerId: owner.id })
      let snapshot: DiffSnapshot | undefined, nativeRef: TaskReviewNativeRef | undefined, sourceVersion: string | undefined
      if (hasPull) {
        const token = { token: 'fixture-native-' + randomUUID(), githubAccountId: String(1_000_000 + tokens.size),
          expiresAt: new Date(Date.now() + 3_600_000) }
        tokens.set(owner.id, token)
        await saveGitHubConnection(owner.id, { githubAccountId: token.githubAccountId, githubLogin: 'task-send-fixture' },
          { access_token: token.token, expires_in: 3600 })
        await pool.query(`INSERT INTO run_publications("runId","userId","issueId","remoteUrl","remoteKey",branch,status,"pullRequest")
          VALUES($1,$2,$3,$4,$5,$6,'published',$7)`, [runId, owner.id, taskId, remote, repositoryKey, branch, { url: pullUrl }])
        const { factory } = await associatedGitHubPull(pool, scope)
        assert.ok(factory); assert.equal(factory.taskId, blueprint.taskId)
        assert.equal(factory.producerRunId, runId); assert.equal(factory.sha, headSha)
        const tree = (side: 'before' | 'after') => new Map(files.flatMap(file => {
          const bytes = file[side]
          return bytes ? [[side === 'before' ? file.previousPath ?? file.path : file.path,
            { sha: gitBlobHash(bytes, headSha), mode: '100644', size: bytes.length }] as const] : []
        }))
        for (const file of files) {
          assert.equal(await git(worktree, 'rev-parse', baseSha + ':' + (file.previousPath ?? file.path)), gitBlobHash(file.before, headSha))
          if (file.after) assert.equal(await git(worktree, 'rev-parse', headSha + ':' + file.path), gitBlobHash(file.after, headSha))
        }
        const metadata = buildGitHubManifest({ repoId, repositoryId, baseSha, headSha, before: tree('before'), after: tree('after'),
          nativeFiles: files.map(file => ({ path: file.path, previousPath: file.previousPath, status: file.status, sha: gitBlobHash(file.after ?? file.before, headSha),
            additions: file.after ? 1 : 0, deletions: 1, patchSha256: digest(file.patch), page: 1 })) })
        const sourceAccess = { kind: 'github' as const, repositoryId, pullRequestNumber: pullNumber, pullRequestBaseSha: targetBaseSha, manifestComplete: true as const }
        const revision = manifestRevision('pull_request', baseSha, headSha, null, metadata, sourceAccess)
        nativeRef = { runId, repoId, repositoryId, number: pullNumber, baseSha: targetBaseSha, headSha }; sourceVersion = revision.version
        if (!options.native) {
          const patches = new Map<string, DiffFilePatch>()
          for (const file of metadata) {
            const bytes = files.find(value => value.path === file.path)!
            patches.set(file.path, buildGitHubFilePatch({ snapshotId: randomUUID(), sourceVersion: revision.version, file,
              before: bytes.before, after: bytes.after, nativePatch: bytes.patch }, mask))
          }
          snapshot = await withReviewTransaction(pool, pool, who, runId, repoId, (tx, fresh) => retainDiffSnapshot(tx, fresh,
            { revision, files: metadata, patches, sourceAccess, factory, pullRequest: { number: pullNumber, url: pullUrl, headSha, baseSha, state: 'open' } }, mask))
        }
      } else {
        const captured = await takeCheckpoint({ repoPath: repository, worktree, baseCommit: baseSha, repoId })
        assert.ok(captured)
        const evidence = checkpointReviewEvidence.parse(captured.checkpoint.review)
        assert.equal(evidence.reason, null); assert.ok(evidence.blobs.length > 0)
        const prepared = prepareCheckpointReview(captured.checkpoint, repoId, mask)
        assert.equal(prepared.reason, null)
        snapshot = await withReviewTransaction(pool, pool, who, runId, repoId, async (tx, fresh) => {
          await retainCheckpointReview(tx, fresh, prepared, new Date(captured.checkpoint.takenAt), mask)
          const { rows: [saved] } = await tx.query<{ snapshotId: string; reason: string | null }>(
            'SELECT "snapshotId",reason FROM coding_workspace_checkpoint_reviews WHERE "runId"=$1', [runId])
          assert.ok(saved?.snapshotId); assert.equal(saved.reason, null)
          return readDiffSnapshot(tx, fresh, saved.snapshotId)
        })
      }
      type Inline = { id: string; pull_request_review_id: string; user: { id: string }; pull_request_url: string; body: string;
        path: string; side: string; start_side: string | null; original_line: number; original_start_line: number | null;
        original_commit_id: string; in_reply_to_id: null }
      const state = { throwAfterPost: false, visible: true, mutationStatus: 200, headSha, baseSha: targetBaseSha,
        sourceFault: 'none' as 'none' | 'incomplete-files' | 'duplicate-file' | 'truncated-tree' | 'bad-blob' | 'missing-patch',
        checkStatus: 'failure' as 'failure' | 'success', checkIncomplete: false,
        mutationBody: { message: 'Fixture mutation refused' } as Record<string, unknown>, pullAuthorId: undefined as string | undefined,
        mutationBodyMode: 'json' as 'json' | 'empty' | 'broken',
        inline: [] as Inline[], receipt: null as Record<string, unknown> | null,
        beforePost: undefined as (() => Promise<void>) | undefined, afterPost: undefined as (() => Promise<void>) | undefined,
        beforeRepositoryRead: undefined as (() => Promise<void>) | undefined }
      const calls: { method: string; path: string; body?: Record<string, unknown> }[] = []
      const providerResponse = async (input: RequestInfo | URL, init: RequestInit = {}) => {
        assert.ok(hasPull, 'a checkpoint without a PR must not attempt any provider HTTP')
        const target = new URL(String(input)), method = init.method ?? 'GET', token = tokens.get(owner.id)!
        if (target.origin === 'https://api.github.com' && method === 'GET' && (target.pathname === '/user' || target.pathname === '/user/installations' || target.pathname === '/user/installations/1/repositories' || (target.pathname === apiPath && init.credentials !== 'omit'))) {
          return routedAuth(input, init)
        }
        assert.equal(target.origin, 'https://api.github.com'); assert.equal(init.redirect, 'error'); assert.equal(init.credentials, 'omit')
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + token.token)
        const payload = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
        calls.push({ method, path: target.pathname, body: payload })
        if (method === 'GET' && target.pathname === apiPath) return Response.json({ id: repositoryId, full_name: fullName })
        if (method === 'GET' && target.pathname === `${apiPath}/pulls/${pullNumber}`)
          return Response.json({ number: pullNumber, html_url: pullUrl, state: 'open', merged: false, changed_files: files.length,
            ...(state.pullAuthorId ? { user: { id: state.pullAuthorId } } : {}),
            base: { sha: state.baseSha, repo: { id: repositoryId, full_name: fullName } }, head: { sha: state.headSha } })
        if (method === 'GET' && target.pathname === `${apiPath}/compare/${targetBaseSha}...${headSha}`)
          return Response.json({ base_commit: { sha: targetBaseSha }, merge_base_commit: { sha: baseSha } })
        if (method === 'GET' && target.pathname === `${apiPath}/pulls/${pullNumber}/files`) {
          const selected = state.sourceFault === 'incomplete-files' ? files.slice(0, 1)
            : state.sourceFault === 'duplicate-file' ? [files[0]!, files[0]!] : files
          return Response.json(selected.map(file => ({ filename: file.path, status: file.status, ...(file.previousPath ? { previous_filename: file.previousPath } : {}),
            sha: gitBlobHash(file.after ?? file.before, headSha), additions: file.after ? 1 : 0, deletions: 1,
            ...(state.sourceFault === 'missing-patch' ? {} : { patch: file.patch }) })))
        }
        for (const side of ['before', 'after'] as const) {
          const commit = side === 'before' ? baseSha : headSha, tree = side === 'before' ? baseTree : headTree
          if (method === 'GET' && target.pathname === `${apiPath}/git/commits/${commit}`)
            return Response.json({ sha: commit, tree: { sha: tree } })
          if (method === 'GET' && target.pathname === `${apiPath}/git/trees/${tree}`)
            return Response.json({ sha: tree, truncated: state.sourceFault === 'truncated-tree', tree: files.flatMap(file => {
              const bytes = file[side]
              return bytes ? [{ path: side === 'before' ? file.previousPath ?? file.path : file.path, type: 'blob',
                mode: '100644', sha: gitBlobHash(bytes, headSha), size: bytes.length }] : []
            }) })
          for (const file of files) {
            const bytes = file[side]
            if (!bytes) continue
            const sha = gitBlobHash(bytes, headSha)
            if (method === 'GET' && target.pathname === `${apiPath}/git/blobs/${sha}`)
              return Response.json({ sha, size: bytes.length, encoding: 'base64', content: state.sourceFault === 'bad-blob'
                ? Buffer.from('not the retained Git blob').toString('base64') : bytes.toString('base64') })
          }
        }
        if (method === 'GET' && target.pathname === `${apiPath}/commits/${headSha}/check-suites`) return Response.json({ total_count: 1 })
        if (method === 'GET' && target.pathname === `${apiPath}/commits/${headSha}/check-runs`)
          return Response.json({ total_count: state.checkIncomplete ? 2 : 1, check_runs: [{ id: '9007199254741041', head_sha: headSha,
            name: 'Full native validation', status: 'completed', conclusion: state.checkStatus, completed_at: '2026-11-29T00:00:00Z',
            output: { title: 'Retained failure', summary: 'Complete native check finding.', text: null } }] })
        if (method === 'GET' && target.pathname === `${apiPath}/commits/${headSha}/status`)
          return Response.json({ sha: headSha, total_count: 0, repository: { id: repositoryId, full_name: fullName }, statuses: [] })
        if (method === 'POST' && target.pathname === `${apiPath}/pulls/${pullNumber}/reviews`) {
          await state.beforePost?.(); assert.ok(payload && Array.isArray(payload.comments))
          if (state.mutationStatus !== 200) {
            if (state.mutationBodyMode === 'empty') return new Response(null, { status: state.mutationStatus })
            if (state.mutationBodyMode === 'broken') return new Response(new ReadableStream<Uint8Array>({
              start(controller) { controller.error(new Error('Fixture provider rejection body interrupted')) },
            }), { status: state.mutationStatus })
            return Response.json(state.mutationBody, { status: state.mutationStatus })
          }
          state.receipt = { id: reviewId, body: payload.body, user: { id: token.githubAccountId },
            html_url: `${pullUrl}#pullrequestreview-${reviewId}`, pull_request_url: `https://api.github.com${apiPath}/pulls/${pullNumber}`,
            commit_id: payload.commit_id, state: 'CHANGES_REQUESTED', submitted_at: new Date().toISOString() }
          assert.equal(payload.event, 'REQUEST_CHANGES')
          state.inline = payload.comments.map((value, index) => {
            const comment = value as { path: string; body: string; side: string; line: number; start_line?: number; start_side?: string }
            return { id: (9007199254741100n + BigInt(index)).toString(), pull_request_review_id: reviewId, user: { id: token.githubAccountId },
              pull_request_url: `https://api.github.com${apiPath}/pulls/${pullNumber}`, body: comment.body, path: comment.path, side: comment.side,
              start_side: comment.start_side ?? null, original_line: comment.line, original_start_line: comment.start_line ?? null,
              original_commit_id: String(payload.commit_id), in_reply_to_id: null }
          })
          await state.afterPost?.()
          if (state.throwAfterPost && !options.http) throw new DOMException('Fixture lost an accepted provider response', 'TimeoutError')
          return Response.json(state.receipt)
        }
        if (method === 'GET' && target.pathname === `${apiPath}/pulls/${pullNumber}/reviews`)
          return Response.json(state.visible && state.receipt ? [state.receipt] : [])
        if (method === 'GET' && target.pathname === `${apiPath}/pulls/${pullNumber}/comments`) return Response.json(state.inline)
        throw new Error(`Unexpected fixture GitHub operation ${method} ${target.pathname}`)
      }
      const providerStart = githubHttp.requests.length
      if (options.http) {
        const previousHandler = githubHttp.state.onRequest
        githubHttp.state.onRequest = async (target, incoming, bodyText, outgoing) => {
          if (target.pathname === apiPath && incoming.method === 'GET') {
            await state.beforeRepositoryRead?.()
            return undefined
          }
          if (!target.pathname.startsWith(apiPath + '/')) return undefined
          const headers = new Headers()
          for (const [key, value] of Object.entries(incoming.headers))
            if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(',') : value)
          const response = await providerResponse('https://api.github.com' + target.pathname + target.search,
            { method: incoming.method, headers, ...(bodyText ? { body: bodyText } : {}), credentials: 'omit', redirect: 'error' })
          if (incoming.method === 'POST' && state.throwAfterPost && response.status === 200) {
            // The real provider accepted and retained the review. Lose its
            // actual HTTP body, not a fabricated exception from fetch().
            const body = Buffer.from(await response.text())
            outgoing.writeHead(200, { 'content-type': 'application/json', 'content-length': body.length })
            outgoing.flushHeaders(); outgoing.write(body.subarray(0, 1))
            await new Promise<void>(resolve => setImmediate(() => { outgoing.destroy(); resolve() }))
            return true
          }
          return response
        }
        context.after(() => { githubHttp.state.onRequest = previousHandler })
        context.mock.method(globalThis, 'fetch', routedAuth)
      } else context.mock.method(globalThis, 'fetch', providerResponse)
      const submission = (change: Partial<TaskReviewSubmission> = {}): TaskReviewSubmission => { assert.ok(snapshot); return { reviewRef: reference(snapshot),
        ...(options.pr ? { githubEvent: 'REQUEST_CHANGES' as const } : {}),
        comments: [{ path: 'alpha.txt', line: 1, side: 'new', body: '保留完整边界；please fix this changed line.' }],
        note: '请结合这条反馈继续原 Task，保留原分支。', attachedChecks: [], idempotencyKey: randomUUID(), ...change } }
      const nativeSubmission = (change: Partial<TaskNativeReviewSubmission> = {}): TaskNativeReviewSubmission => {
        assert.ok(nativeRef && sourceVersion)
        return { nativeRef, sourceVersion, githubEvent: 'REQUEST_CHANGES', comments: [{ path: 'alpha.txt', line: 1, side: 'new', body: 'Native feedback without an archive.' }],
          note: 'Continue the original Task with this complete native source.', attachedChecks: [], idempotencyKey: randomUUID(), ...change }
      }
      const send = async (value: Record<string, unknown>, person = who, selectedTaskId = taskId) => {
        const request = new Request('http://127.0.0.1:3199/api/tasks/' + selectedTaskId + '/review/send', { method: 'POST' })
        const input: TaskReviewHttpInput = { request, actor: person, taskId: selectedTaskId, input: value,
          deps: { ...deps, ...(hasPull ? { external: githubDiffProvider(pool, person.userId, request.signal) } : {}) } }
        const result = await sendTaskReview(input)
        assert.ok(result.context)
        const rendered = await withReviewTransaction(pool, pool, person, result.context.scope.identity.runId, result.context.scope.identity.repoId,
          (tx, fresh) => result.render(tx, fresh))
        const body = rendered.body as SendProjection
        reviewBatchReceipt.parse(body.agent)
        if (body.github) reviewBatchReceipt.parse(body.github)
        return { status: rendered.status ?? result.status ?? 200, body }
      }
      const rows = async () => ({
        comments: (await pool.query<{ id: string; body: string; draft: boolean; anchor: Record<string, unknown> }>(
          'SELECT id,body,draft,anchor FROM coding_workspace_review_comments WHERE "boardId"=$1 ORDER BY id', [scope.boardId])).rows,
        batches: (await pool.query<ReviewBatchRow>('SELECT * FROM coding_workspace_review_batches WHERE "boardId"=$1 ORDER BY id', [scope.boardId])).rows,
        plans: (await pool.query<{ requestId: string; response: Plan }>('SELECT "requestId",response FROM coding_workspace_review_receipts WHERE "boardId"=$1 AND action=\'task_send\' ORDER BY "requestId"', [scope.boardId])).rows,
        receipts: (await pool.query('SELECT * FROM coding_workspace_review_receipts WHERE "boardId"=$1 ORDER BY "requestId"', [scope.boardId])).rows,
        messages: (await pool.query<{ id: string; runId: string; userId: string; text: string; origin: string; mailboxWakeDepth: number }>(
          'SELECT m.* FROM run_messages m JOIN agent_runs r ON r.id=m."runId" WHERE r."issueId"=$1 AND r."userId"=$2 ORDER BY m.id', [taskId, owner.id])).rows,
        children: (await pool.query('SELECT id FROM agent_runs WHERE "issueId"=$1 AND "userId"=$2 AND id<>$3', [taskId, owner.id, runId])).rows,
        operations: (await pool.query('SELECT * FROM operation_ledger WHERE "workspaceId"=$1 ORDER BY "operationId"', [workspaceId])).rows,
        revision: Number((await pool.query('SELECT revision FROM coding_workspace_review_boards WHERE id=$1', [scope.boardId])).rows[0].revision),
      })
      const posts = () => calls.filter(call => call.method === 'POST')
      return { owner, member, workspaceId, who, viewer, taskId, runId, repoId, deviceId, scope, get snapshot() { assert.ok(snapshot); return snapshot }, source, state, worktree,
        headSha, submission, nativeSubmission, send, rows, calls, posts,
        providerRequests: () => githubHttp.requests.slice(providerStart) }
    }
    type Fixture = Awaited<ReturnType<typeof fixture>>
    /** A real socket enters the exported production POST, request scope,
     * BetterAuth and PG. Only the HTTP bridge and external GitHub are fixtures;
     * this is source-route integration, not a compiled application listener. */
    async function clientHttp(context: TestContext, f: Fixture) {
      const sessionToken = async (person: User) => {
        const { rows: [session] } = await pool.query<{ token: string }>('SELECT token FROM "session" WHERE id=$1', [person.sessionId])
        assert.ok(session); return session.token
      }
      const state = { authorization: 'Bearer ' + await sessionToken(f.owner), workspaceId: f.workspaceId, loseResponse: false }
      const wire: { input: unknown; status: number; body: SendProjection | { error: string } }[] = [], errors: unknown[] = []
      const owners = new Set<Promise<void>>()
      const server = createServer((incoming, outgoing) => {
        const owner = (async () => {
          try {
            assert.ok(incoming.url?.startsWith(`/api/tasks/${f.taskId}/review`))
            const method = incoming.method ?? 'GET'
            assert.ok(method === 'GET' || method === 'POST')
            if (method === 'POST') assert.equal(incoming.url, `/api/tasks/${f.taskId}/review/send`)
            const chunks: Buffer[] = []
            for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
            const body = Buffer.concat(chunks).toString(), headers = new Headers(), abort = new AbortController()
            for (const [key, value] of Object.entries(incoming.headers))
              if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(',') : value)
            outgoing.once('close', () => { if (!outgoing.writableEnded) abort.abort() })
            const request = new Request('http://127.0.0.1:3199' + incoming.url, { method, headers, ...(method === 'POST' ? { body } : {}), signal: abort.signal })
            const response = await runRequestScope(createRequestScope(request), () => (method === 'POST' ? sendHttp : readHttp)(request,
              { params: Promise.resolve({ taskId: f.taskId }) }))
            const text = await response.text()
            wire.push({ input: body ? JSON.parse(body) : null, status: response.status, body: JSON.parse(text) })
            assert.equal(response.headers.get('cache-control'), 'private, no-store')
            if (state.loseResponse) { outgoing.destroy(); return }
            outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(text)
          } catch (error) { errors.push(error); outgoing.writeHead(500); outgoing.end() }
        })()
        owners.add(owner); void owner.finally(() => owners.delete(owner))
      })
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
      context.after(async () => {
        server.closeAllConnections()
        await Promise.all(owners)
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        assert.deepEqual(errors, []); assert.equal(owners.size, 0)
        assert.equal(server.listening, false)
        // Node can hide an after-hook error when the test body already failed.
        // Emit this receipt only after the real listener and owners are closed.
        context.diagnostic(JSON.stringify({ boundary: 'review-client-http-cleanup', case: context.name,
          activeOwners: owners.size, errors: errors.length, listening: server.listening }))
      })
      const address = server.address(); assert.ok(address && typeof address !== 'string')
      const providerFetch = globalThis.fetch
      context.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init: RequestInit = {}) => {
        if (!String(input).startsWith('/')) return providerFetch(input, init)
        const headers = new Headers(init.headers)
        headers.set('authorization', state.authorization); headers.set('x-mikka-workspace-id', state.workspaceId)
        return realFetch(new URL(String(input), 'http://127.0.0.1:' + address.port), { ...init, headers })
      })
      return { state, wire, sessionToken }
    }
    async function noPreparation(f: Fixture) {
      const saved = await f.rows()
      for (const key of ['comments', 'batches', 'plans', 'receipts', 'messages', 'children', 'operations'] as const)
        assert.equal(saved[key].length, 0, key + ' must stay empty')
      assert.equal(saved.revision, 0); assert.equal(f.posts().length, 0)
    }
    /** Lose only the acknowledged result of a real APP COMMIT. PostgreSQL
     * executes every statement; a separate pool read proves durable facts.
     * This is the existing transaction seam, not a simulated SQL success. */
    function loseCommitAcknowledgement(context: TestContext, matches: (text: string, values: unknown[]) => boolean) {
      const originals = new Map<PoolClient, PoolClient['query']>(), armed = new WeakSet<PoolClient>()
      const failure = new Error('Fixture lost the result of an acknowledged PostgreSQL COMMIT')
      let lost = 0
      const attach = (client: PoolClient) => {
        if (originals.has(client)) return
        const original = client.query
        originals.set(client, original)
        ;(client as { query: unknown }).query = (...args: unknown[]) => {
          const first = args[0], text = typeof first === 'string' ? first : (first as { text?: unknown } | null)?.text
          const values = Array.isArray(args[1]) ? args[1] : []
          if (typeof text === 'string' && matches(text, values)) armed.add(client)
          if (typeof text === 'string' && /^\s*(?:begin|rollback)\b/i.test(text)) armed.delete(client)
          const pending: unknown = Reflect.apply(original, client, args)
          if (typeof text !== 'string' || !/^\s*COMMIT\s*;?\s*$/i.test(text) || !armed.has(client) || lost) return pending
          assert.ok(pending instanceof Promise, 'the actual domain COMMIT uses its promise result')
          return pending.then(result => {
            assert.equal((result as { command: string }).command, 'COMMIT')
            lost++; armed.delete(client); throw failure
          })
        }
      }
      pool.on('acquire', attach)
      context.after(() => { pool.off('acquire', attach); for (const [client, original] of originals) client.query = original })
      return { failure, lost: () => lost }
    }
    async function oneMessage(f: Fixture, result: Awaited<ReturnType<Fixture['send']>>, input: TaskReviewSubmission) {
      assert.equal(result.status, 200); assert.equal(result.body.state, 'sent')
      assert.deepEqual(result.body.reviewRef, input.reviewRef); assert.equal(result.body.attempt, 1)
      assert.equal(result.body.agent.state, 'accepted'); assert.equal(result.body.agent.delivery?.runId, f.runId)
      const saved = await f.rows(), agent = saved.batches.find(row => row.destination === 'agent')!
      assert.equal(saved.messages.length, 1); assert.equal(saved.children.length, 0)
      assert.equal(saved.messages[0]!.id, result.body.messageId)
      assert.equal(result.body.messageId, result.body.agent.delivery?.messageId)
      assert.equal(saved.messages[0]!.runId, f.runId); assert.equal(saved.messages[0]!.userId, f.owner.id)
      assert.equal(saved.messages[0]!.origin, 'owner'); assert.equal(saved.messages[0]!.mailboxWakeDepth, -1)
      assert.ok(!('text' in agent.input.agent!))
      assert.ok(saved.messages[0]!.text.includes(input.note!))
      for (const comment of input.comments) assert.ok(saved.messages[0]!.text.includes(comment.body))
      assert.ok(saved.comments.every(comment => !comment.draft)); assert.ok(f.source.reads >= 1)
    }

    await t.test('native HTTP send persists the original dual batches before one provider effect without an archive', async t => {
      const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission()
      const archiveCount = async () => Number((await pool.query<{ count: string }>(
        'SELECT count(*) FROM coding_workspace_snapshots WHERE "boardId"=$1', [f.scope.boardId])).rows[0]!.count)
      assert.equal(await archiveCount(), 0)
      f.state.beforePost = async () => {
        const saved = await f.rows()
        assert.equal(saved.plans.length, 1); assert.equal(saved.batches.length, 2); assert.equal(saved.receipts.length, 3)
        assert.equal(saved.comments.length, 0); assert.equal(saved.messages.length, 0); assert.equal(await archiveCount(), 0)
        for (const batch of saved.batches) {
          assert.equal(batch.snapshotId, null); assert.equal(batch.input.version, 2)
          if (batch.input.version !== 2) assert.fail('The real prepared batch must contain native v2 input')
          assert.deepEqual(batch.input.source.reference, input.nativeRef); assert.equal(batch.input.sourceVersion, input.sourceVersion)
          assert.ok(batch.sourceEvidence); assert.equal(batch.input.commentIds.length, 1)
        }
        assert.deepEqual(saved.batches[0]!.input.commentIds, saved.batches[1]!.input.commentIds)
      }
      const bridge = await clientHttp(t, f)
      const response = await fetch(`/api/tasks/${f.taskId}/review/send`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
      assert.equal(response.status, 200, 'The existing authenticated HTTP entry must accept the native frozen reference')
      const body = z.object({ submissionId: z.uuid(), nativeRef: taskReviewNativeRef, sourceVersion: z.string(),
        state: z.literal('sent'), agent: reviewBatchReceipt, github: reviewBatchReceipt, messageId: z.uuid() }).parse(await response.json())
      assert.deepEqual(body.nativeRef, input.nativeRef); assert.equal(body.sourceVersion, input.sourceVersion)
      assert.equal(body.agent.state, 'accepted'); assert.equal(body.github.state, 'accepted')
      const saved = await f.rows()
      assert.equal(f.posts().length, 1); assert.equal(saved.messages.length, 1); assert.equal(saved.comments.length, 0)
      assert.equal(await archiveCount(), 0, 'The Agent live witness must not fall back to the archived v1 capture wrapper')
      assert.equal(saved.messages[0]!.id, body.messageId); assert.equal(saved.messages[0]!.runId, f.runId)
      assert.ok(input.note); assert.ok(saved.messages[0]!.text.includes(input.note)); assert.ok(saved.messages[0]!.text.includes(input.comments[0]!.body))
      assert.equal(saved.children.length, 0); assert.ok(f.source.reads > 0)
      assert.equal(bridge.wire.length, 1); assert.deepEqual(bridge.wire[0]!.input, input)
      assert.ok(f.providerRequests().some(call => call.pathname.startsWith(`${apiPath}/git/blobs/`)))
      const calls = f.providerRequests().length, before = await f.rows()
      const query = { nativeRef: JSON.stringify(input.nativeRef), sourceVersion: input.sourceVersion }
      const history = async (selection: Record<string, string>) => {
        const response = await fetch(`/api/tasks/${f.taskId}/review?` + new URLSearchParams({ ...query, ...selection }))
        assert.equal(response.status, 200, await response.clone().text())
        const result = await response.json(); assert.equal(result.readOnly, true); return result
      }
      const sent = await history({ history: 'send', submissionId: body.submissionId })
      assert.equal(sent.submissionId, body.submissionId); assert.equal(sent.agent.batchId, body.agent.batchId)
      assert.equal(sent.github.batchId, body.github.batchId); assert.equal(sent.messageId, body.messageId)
      const deliveries = await history({ history: 'deliveries' })
      assert.deepEqual(deliveries.batches.map((item: ReviewBatchReceipt) => item.batchId).sort(), [body.agent.batchId, body.github.batchId].sort())
      const comments = await history({ history: 'comments', path: 'alpha.txt' })
      assert.equal(comments.comments.length, 1); assert.equal(comments.comments[0].body, input.comments[0]!.body)
      assert.equal(comments.comments[0].anchor.version, 2); assert.equal(comments.comments[0].anchor.sourceVersion, input.sourceVersion)
      assert.deepEqual(await f.rows(), before); assert.equal(f.providerRequests().length, calls, 'retained GET readers do no provider I/O')
    })

    await t.test('native HTTP send holds production writes before any preparation and keeps preview and retained readers available', async t => {
      const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission()
      await clientHttp(t, f)
      const names = ['MIKKA_DEPLOYMENT_STAGE', 'MIKKA_DEPLOYMENT_ENVIRONMENT', 'NODE_ENV'] as const
      const previous = names.map(name => [name, process.env[name]] as const)
      t.after(() => {
        for (const [name, value] of previous) {
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
        }
      })
      delete process.env.MIKKA_DEPLOYMENT_ENVIRONMENT
      Object.assign(process.env, { MIKKA_DEPLOYMENT_STAGE: 'production', NODE_ENV: 'production' })
      const post = () => fetch(`/api/tasks/${f.taskId}/review/send`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
      const before = await f.rows(), providerCalls = f.providerRequests().length
      for (const stage of ['explicit production', 'unlabelled production build']) {
        if (stage === 'unlabelled production build') delete process.env.MIKKA_DEPLOYMENT_STAGE
        const refused = await post()
        assert.equal(refused.status, 409, stage)
        assert.deepEqual(await refused.json(), { error: 'workspace_review_unavailable' })
        assert.deepEqual(await f.rows(), before)
        assert.equal(f.providerRequests().length, providerCalls)
        assert.equal(f.source.reads, 0)
      }

      process.env.MIKKA_DEPLOYMENT_STAGE = 'preview'
      const sent = await post()
      assert.equal(sent.status, 200, await sent.clone().text())
      const { submissionId } = z.object({ submissionId: z.uuid() }).parse(await sent.json())
      assert.equal(f.posts().length, 1)
      const retained = await f.rows()
      assert.equal(retained.batches.length, 2)
      assert.ok(retained.batches.every(row => row.input.version === 2))

      process.env.MIKKA_DEPLOYMENT_STAGE = 'production'
      const query = new URLSearchParams({ nativeRef: JSON.stringify(input.nativeRef), sourceVersion: input.sourceVersion,
        history: 'send', submissionId })
      const history = await fetch(`/api/tasks/${f.taskId}/review?` + query)
      assert.equal(history.status, 200, await history.clone().text())
      assert.equal((await history.json()).submissionId, submissionId)
      assert.deepEqual(await f.rows(), retained)
      assert.equal(f.posts().length, 1)
    })

    await t.test('native HTTP exact replay and reordered semantic aliases retain one canonical parent and two children', async t => {
      const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission({ comments: [
        { path: 'alpha.txt', line: 1, side: 'new', body: 'Alpha finding.' }, { path: 'beta.txt', line: 1, side: 'old', body: 'Beta old-side finding.' },
      ] })
      await clientHttp(t, f)
      const first = await postSend(f.taskId, input)
      assert.equal(first.status, 200); assert.equal(first.body.state, 'sent')
      const canonical = first.body, before = await f.rows(), reads = f.source.reads
      assert.deepEqual(await postSend(f.taskId, input), first)
      assert.deepEqual(await postSend(f.taskId, { ...input, comments: [...input.comments].reverse(), idempotencyKey: randomUUID() }), first)
      assert.equal((await postSend(f.taskId, { ...input, note: 'different under the old key' })).status, 409)
      const saved = await f.rows()
      assert.equal(saved.plans.length, 2); assert.equal(saved.batches.length, 2); assert.equal(saved.messages.length, 1)
      assert.equal(saved.comments.length, 0); assert.equal(f.posts().length, 1); assert.equal(f.source.reads, reads)
      assert.deepEqual(saved.batches, before.batches); assert.deepEqual(saved.messages, before.messages)
      assert.ok(saved.plans.every(row => row.response.id === canonical.submissionId))
    })

    await t.test('native rename, deletion and EOF anchors retain the actual merge-base separately from the target tip', async t => {
      const f = await fixture(t, { native: true, http: true, nativeComplex: true }), input = f.nativeSubmission({ comments: [
        { path: 'renamed.txt', line: 1, side: 'old', body: 'Preserve the original renamed side.' },
        { path: 'renamed.txt', line: 2, side: 'new', body: 'Check the last context line.' },
        { path: 'deleted.txt', line: 1, side: 'old', body: 'Explain this deletion.' },
        { path: 'eof.txt', line: 1, side: 'new', body: 'Retain the actual no-newline end of file.' },
      ] })
      assert.notEqual(input.nativeRef.baseSha, f.source.entry.baseCommit)
      const result = await f.send(input), saved = await f.rows()
      assert.equal(result.body.state, 'sent'); assert.equal(f.posts().length, 1); assert.equal(saved.messages.length, 1)
      const agent = saved.batches.find(row => row.destination === 'agent')!
      assert.equal(agent.input.version, 2); if (agent.input.version !== 2) assert.fail('Native source must remain v2')
      assert.equal(agent.input.source.diffBaseSha, f.source.entry.baseCommit)
      assert.equal(agent.input.source.reference.baseSha, input.nativeRef.baseSha)
      assert.equal(agent.input.agent!.comments.length, input.comments.length)
      for (const comment of agent.input.agent!.comments) {
        assert.equal(comment.anchor.sourceVersion, input.sourceVersion)
        if (comment.anchor.path === 'renamed.txt') assert.equal(comment.anchor.previousPath, 'before-name.txt')
        if (comment.anchor.path === 'deleted.txt') assert.equal(comment.anchor.side, 'LEFT')
      }
      assert.equal(f.state.inline.find(comment => comment.path === 'eof.txt')!.original_line, 1)
      assert.equal(f.state.inline.find(comment => comment.path === 'deleted.txt')!.side, 'LEFT')
      assert.ok(f.source.reads > 0); assert.equal(saved.comments.length, 0)
      assert.equal((await pool.query('SELECT 1 FROM coding_workspace_snapshots WHERE "boardId"=$1', [f.scope.boardId])).rowCount, 0)
    })

    await t.test('concurrent native submissions share the original canonical children and effect identities', async t => {
      const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission()
      const results = await Promise.all([f.send(input), f.send({ ...input, idempotencyKey: randomUUID() })])
      assert.equal(results[0]!.body.submissionId, results[1]!.body.submissionId)
      assert.equal(results[0]!.body.agent.batchId, results[1]!.body.agent.batchId)
      const final = await f.send(input), saved = await f.rows()
      assert.equal(final.body.state, 'sent'); assert.equal(saved.messages.length, 1); assert.equal(saved.batches.length, 2)
      assert.equal(saved.plans.length, 2); assert.equal(saved.comments.length, 0); assert.equal(f.posts().length, 1)
    })

    for (const fault of ['incomplete-files', 'duplicate-file', 'truncated-tree', 'bad-blob', 'missing-patch'] as const)
      await t.test(`native ${fault} provider evidence fails before any durable preparation or effect`, async t => {
        const f = await fixture(t, { native: true, http: true }); f.state.sourceFault = fault
        await assert.rejects(() => f.send(f.nativeSubmission()), error => error instanceof WorkspaceReviewError || error instanceof CodingWorkspaceError)
        await noPreparation(f); assert.equal(f.source.reads, 0)
      })

    await t.test('native frozen source, geometry and caller identity remain mandatory before prepare', async t => {
      const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission()
      for (const changed of [
        { ...input, sourceVersion: '0'.repeat(64) },
        { ...input, nativeRef: { ...input.nativeRef, headSha: 'a'.repeat(40) } },
        { ...input, nativeRef: { ...input.nativeRef, baseSha: 'a'.repeat(40) } },
      ]) await assert.rejects(() => f.send(changed), code('workspace_snapshot_outdated'))
      await assert.rejects(() => f.send({ ...input, nativeRef: { ...input.nativeRef, repoId: randomUUID() } }), code('workspace_not_found'))
      await assert.rejects(() => f.send({ ...input, comments: [{ ...input.comments[0]!, line: 99 }] }), code('workspace_review_anchor_invalid'))
      await assert.rejects(() => f.send(input, f.viewer), error => error instanceof TaskReviewDenied && error.reason === 'not_owner_send')
      await pool.query('UPDATE "session" SET "expiresAt"=now()-interval \'1 second\' WHERE id=$1', [f.owner.sessionId])
      await assert.rejects(() => f.send(input), code('workspace_not_found'))
      await noPreparation(f)
    })

    await t.test('native selected failed Checks freeze current same-head provider evidence in both deliveries', async t => {
      const f = await fixture(t, { native: true, http: true }), id = `github-native-check:${repositoryId}:${f.headSha}:check_run:9007199254741041`
      const result = await f.send(f.nativeSubmission({ attachedChecks: [id] }))
      assert.equal(result.body.state, 'sent')
      const saved = await f.rows(), agent = saved.batches.find(row => row.destination === 'agent')!
      assert.deepEqual(agent.input.agent!.failedCheckRefs, [id])
      assert.equal(agent.input.agent!.failedChecks?.[0]?.headSha, f.headSha)
      assert.match(agent.input.agent!.failedChecks![0]!.logExcerpt, /Complete native check finding/)
      assert.match(String(f.posts()[0]!.body!.body), /Complete native check finding/)
      assert.equal(f.posts().length, 1); assert.equal(saved.messages.length, 1)
    })

    for (const fault of ['foreign', 'duplicate', 'passed', 'incomplete'] as const)
      await t.test(`native ${fault} selected Check cannot be omitted from a new send`, async t => {
        const f = await fixture(t, { native: true, http: true }), id = `github-native-check:${repositoryId}:${f.headSha}:check_run:9007199254741041`
        if (fault === 'passed') f.state.checkStatus = 'success'
        if (fault === 'incomplete') f.state.checkIncomplete = true
        const checks = fault === 'foreign' ? [id.replace(repositoryId, '2')] : fault === 'duplicate' ? [id, id] : [id]
        await assert.rejects(() => f.send(f.nativeSubmission({ attachedChecks: checks })), error => error instanceof WorkspaceReviewError || error instanceof CodingWorkspaceError)
        await noPreparation(f)
      })

    await t.test('native fifty short comments keep their complete original bodies within the existing byte budgets', async t => {
      const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission({ note: '', comments: Array.from({ length: 50 }, (_, index) =>
        ({ path: 'alpha.txt', line: 1, side: index % 2 ? 'old' : 'new', body: String(index) })) })
      const result = await f.send(input); assert.equal(result.body.state, 'sent')
      const saved = await f.rows(), agent = saved.batches.find(row => row.destination === 'agent')!
      assert.equal(agent.input.agent!.comments.length, 50); assert.equal(f.state.inline.length, 50)
      for (const comment of input.comments) assert.ok(agent.input.agent!.comments.some(retained => retained.body === comment.body))
      const { deviceWork } = await import('../../device-link')
      const { commands: [command] } = await deviceWork(f.deviceId, [])
      assert.ok(command?.kind === 'input' && command.inputContext)
      assert.equal(command.messageId, result.body.messageId)
      assert.match(command.text, /^Apply this workspace review/)
      const [source, ...comments] = command.inputContext.filter(block => block.kind === 'evidence').map(block => JSON.parse(block.text))
      assert.equal(source.version, 2); assert.deepEqual(source.source.reference, input.nativeRef)
      assert.ok(!('snapshotId' in source))
      assert.deepEqual(comments, agent.input.agent!.comments)
      assert.deepEqual(new Set(comments.map(comment => comment.anchor.side)), new Set(['LEFT', 'RIGHT']))
      const sizes = (await pool.query('SELECT destination,octet_length(input::text) AS bytes FROM coding_workspace_review_batches WHERE "boardId"=$1 ORDER BY destination', [f.scope.boardId])).rows
      for (const row of sizes) assert.ok(row.bytes <= 32_768)
      t.diagnostic(JSON.stringify({ boundary: 'native-fifty-comments', sizes }))
    })

    for (const failure of ['github-child', 'parent-commit'] as const)
      await t.test(`native ${failure} SQL fault rolls back the real parent and both v2 children`, async t => {
        const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission()
        const name = 'native_send_fault_' + randomUUID().replaceAll('-', ''), table = failure === 'github-child'
          ? 'coding_workspace_review_batches' : 'coding_workspace_review_receipts'
        await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          IF NEW."boardId"='${f.scope.boardId}' AND ${failure === 'github-child' ? "NEW.destination='github'" : "NEW.action='task_send'"} THEN
            RAISE EXCEPTION 'task_send_prepare_fixture' USING ERRCODE='P0001'; END IF; RETURN NEW; END $$`)
        await pool.query(failure === 'parent-commit'
          ? `CREATE CONSTRAINT TRIGGER ${name} AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${name}()`
          : `CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`)
        try { await assert.rejects(() => f.send(input), sqlFault); await noPreparation(f) }
        finally { await pool.query(`DROP TRIGGER ${name} ON ${table}`); await pool.query(`DROP FUNCTION ${name}()`) }
        assert.equal((await f.send(input)).body.state, 'sent'); assert.equal(f.posts().length, 1)
      })

    await t.test('native prepare COMMIT acknowledgement loss preserves the real canonical IDs for explicit recovery', async t => {
      const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission()
      const loss = loseCommitAcknowledgement(t, (text, values) => text.includes('INSERT INTO coding_workspace_review_receipts')
        && text.includes("'task_send'") && values[0] === f.scope.boardId)
      await assert.rejects(() => f.send(input), error => error === loss.failure)
      assert.equal(loss.lost(), 1)
      const committed = await f.rows()
      assert.equal(committed.plans.length, 1); assert.equal(committed.batches.length, 2); assert.equal(committed.receipts.length, 3)
      assert.ok(committed.batches.every(row => row.state === 'prepared')); assert.equal(committed.messages.length, 0); assert.equal(f.posts().length, 0)
      const recovered = await f.send(input), saved = await f.rows()
      assert.equal(recovered.body.state, 'sent'); assert.equal(recovered.body.submissionId, committed.plans[0]!.response.id)
      assert.equal(recovered.body.agent.batchId, committed.plans[0]!.response.agent.batchId)
      assert.equal(recovered.body.github!.batchId, committed.plans[0]!.response.github!.batchId)
      assert.equal(saved.batches.length, 2); assert.equal(saved.plans.length, 1); assert.equal(saved.messages.length, 1); assert.equal(f.posts().length, 1)
    })

    await t.test('native Agent COMMIT acknowledgement loss reads the accepted original message without re-dispatch', async t => {
      const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission()
      const loss = loseCommitAcknowledgement(t, (text, values) => text.includes('UPDATE coding_workspace_review_batches SET state=')
        && values[1] === 'accepted' && typeof values[2] === 'object' && values[2] !== null
        && 'destination' in values[2] && values[2].destination === 'agent')
      const first = await f.send(input)
      assert.equal(loss.lost(), 1); assert.equal(first.body.agent.state, 'accepted'); assert.equal(first.body.github!.state, 'accepted')
      const saved = await f.rows(), posts = f.posts().length, reads = f.source.reads
      assert.equal(saved.messages.length, 1); assert.equal(saved.messages[0]!.id, first.body.agent.delivery!.messageId)
      const replay = await f.send(input)
      assert.equal(replay.body.state, 'sent'); assert.equal(replay.body.messageId, saved.messages[0]!.id)
      assert.deepEqual(await f.rows(), saved); assert.equal(f.posts().length, posts); assert.equal(f.source.reads, reads)
    })

    await t.test('native lost provider body reconciles the old frozen review after PR movement without another POST', async t => {
      const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission()
      f.state.throwAfterPost = true; f.state.visible = false
      const first = await f.send(input)
      assert.equal(first.body.state, 'pending'); assert.equal(first.body.github!.state, 'uncertain'); assert.equal(f.posts().length, 1)
      const frozen = await f.rows(), oldReceipt = structuredClone(f.state.receipt), oldInline = structuredClone(f.state.inline)
      f.state.headSha = 'e'.repeat(40)
      assert.equal((await f.send(input)).body.state, 'pending', 'negative readback remains unknown after the PR moves')
      f.state.visible = true; assert.ok(f.state.receipt)
      f.state.receipt.body = 'Wrong marker'
      assert.equal((await f.send(input)).body.state, 'pending')
      f.state.receipt = oldReceipt; f.state.inline[0]!.original_line = 99
      assert.equal((await f.send(input)).body.state, 'pending', 'incomplete inline evidence is not permission to resend')
      f.state.inline = oldInline
      const recovered = await f.send({ ...input, idempotencyKey: randomUUID() }), saved = await f.rows()
      assert.equal(recovered.body.state, 'partial'); assert.equal(recovered.body.github!.state, 'accepted')
      assert.equal(recovered.body.github!.delivery!.headSha, input.nativeRef.headSha)
      assert.equal(recovered.body.agent.state, 'rejected'); assert.equal(recovered.body.agent.reason, 'source_changed')
      assert.equal(recovered.body.submissionId, first.body.submissionId); assert.equal(recovered.body.github!.batchId, first.body.github!.batchId)
      assert.equal(saved.batches.length, frozen.batches.length); assert.equal(saved.messages.length, 0); assert.equal(saved.children.length, 0)
      assert.equal(f.posts().length, 1); assert.equal(f.source.reads, 0)
    })

    await t.test('native accepted GitHub review followed by actual worktree drift is partial with no Agent effect', async t => {
      const f = await fixture(t, { native: true, http: true })
      f.state.afterPost = () => writeFile(join(f.worktree, 'alpha.txt'), 'newer unreviewed work\n')
      const result = await f.send(f.nativeSubmission()), saved = await f.rows()
      assert.equal(result.body.state, 'partial'); assert.equal(result.body.github!.state, 'accepted'); assert.equal(result.body.agent.state, 'rejected')
      assert.equal(saved.messages.length, 0); assert.equal(saved.children.length, 0); assert.equal(f.posts().length, 1); assert.ok(f.source.reads > 0)
    })

    for (const change of ['publication', 'credential'] as const)
      await t.test(`native final ${change} authority change after prepare prevents its first provider effect`, async t => {
        const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission()
        let changed = false
        f.state.beforeRepositoryRead = async () => {
          if (changed || (await f.rows()).plans.length === 0) return
          changed = true
          if (change === 'publication') await pool.query('UPDATE run_publications SET "pullRequest"=$2 WHERE "runId"=$1',
            [f.runId, { url: `https://github.com/${fullName}/pull/${pullNumber + 1}` }])
          else await saveGitHubConnection(f.owner.id, { githubAccountId: tokens.get(f.owner.id)!.githubAccountId, githubLogin: 'task-send-fixture' },
            { access_token: 'synthetic-replaced-credential-' + randomUUID(), expires_in: 3600 })
        }
        const result = await f.send(input), saved = await f.rows()
        assert.equal(changed, true); assert.equal(result.body.state, 'blocked')
        assert.equal(result.body.error, change === 'publication' ? 'workspace_snapshot_outdated' : 'github_permission')
        assert.equal(saved.batches.length, 2); assert.equal(saved.plans.length, 1)
        assert.ok(saved.batches.every(batch => batch.state === 'prepared'))
        assert.equal(saved.operations.length, 0); assert.equal(saved.messages.length, 0); assert.equal(f.posts().length, 0)
      })

    for (const change of ['mask-policy', 'source-secret-stop', 'current-run'] as const)
      await t.test(`native Agent rechecks ${change} after the real worktree witness without undoing GitHub acceptance`, async t => {
        const f = await fixture(t, { native: true, http: true }), input = f.nativeSubmission()
        let changed = false
        f.source.afterRead = async () => {
          if (change !== 'current-run') {
            const { createWorkspaceSecret } = await import('../../secrets/store')
            const before = (await secretMaskerFor({ workspaceId: f.workspaceId, ownerId: f.owner.id })).sourcePolicy
            // All workspace Secrets change the retained-source mask. An unrelated
            // repository isolates that change from the separate live Run stop.
            const repository = change === 'mask-policy' ? 'mikka-fixtures/unrelated-mask-policy' : fullName
            const secret = await createWorkspaceSecret(f.owner.id, f.workspaceId, { name: 'NATIVE_REVIEW_POLICY', kind: 'secret',
              value: 'synthetic-policy-' + randomUUID(), scope: { type: 'repository', repository },
              delivery: { mode: 'direct', exposeToAgent: true } })
            assert.equal(secret.scopeRef, repository)
            assert.notEqual((await secretMaskerFor({ workspaceId: f.workspaceId, ownerId: f.owner.id })).sourcePolicy, before)
            const { rows: [run] } = await pool.query<{ status: string; stopped: boolean }>(
              'SELECT status,"stopRequestedAt" IS NOT NULL AS stopped FROM agent_runs WHERE id=$1', [f.runId])
            assert.deepEqual(run, { status: 'running', stopped: change === 'source-secret-stop' })
          } else {
            const thread = await createThread(db, { workspaceId: f.workspaceId, ownerId: f.owner.id, issueId: f.taskId })
            await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","botId","agentId","deviceId","deviceRepoId",status,prompt,kind,"agentDefinition",thread_id,"workspaceId")
              SELECT $2,"userId","issueId","botId","agentId","deviceId","deviceRepoId",'succeeded','New explicit Task thread','implement',"agentDefinition",$3,"workspaceId"
              FROM agent_runs WHERE id=$1`, [f.runId, randomUUID(), thread.id])
          }
          changed = true
        }
        const result = await f.send(input), saved = await f.rows()
        assert.equal(changed, true); assert.equal(result.body.state, 'partial'); assert.equal(result.body.github!.state, 'accepted')
        assert.equal(result.body.agent.state, 'rejected')
        assert.equal(result.body.agent.reason, change === 'mask-policy' ? 'authorization_changed' : change === 'source-secret-stop' ? 'target_unavailable' : 'source_changed')
        assert.equal(saved.messages.length, 0); assert.equal(saved.children.length, change === 'current-run' ? 1 : 0)
        assert.equal(f.posts().length, 1)
      })

    await t.test('one checkpoint comment and note become exactly one real owner message and durable send plan', async t => {
      const f = await fixture(t), input = f.submission(), result = await f.send(input)
      assert.equal(f.snapshot.revision.source, 'checkpoint'); assert.equal(result.body.github, null)
      await oneMessage(f, result, input)
      const saved = await f.rows()
      assert.equal(saved.comments.length, 1); assert.equal(saved.batches.length, 1); assert.equal(saved.plans.length, 1)
      assert.equal(saved.batches[0]!.sourceEvidence, null, 'non-PR source compatibility is unchanged')
      assert.equal(saved.plans[0]!.response.agent.batchId, result.body.agent.batchId)
      assert.equal(saved.plans[0]!.response.github, undefined); assert.equal(saved.operations.length, 0)
      assert.deepEqual(saved.batches[0]!.input.commentIds, [saved.comments[0]!.id])
      assert.deepEqual(saved.comments[0]!.anchor.snapshotId, f.snapshot.id)
      assert.equal(saved.comments[0]!.anchor.sourceVersion, f.snapshot.revision.version)
      assert.equal(saved.comments[0]!.anchor.side, 'RIGHT'); assert.equal(saved.comments[0]!.anchor.lineEnd, 1)
      assert.equal(saved.batches[0]!.input.agent!.note, input.note); assert.equal(f.calls.length, 0)
    })

    await t.test('Task teammates and actual owner PATs cannot send; an expired real session fails before preparation', async t => {
      const f = await fixture(t), input = f.submission(), patId = randomUUID()
      await pool.query(`INSERT INTO personal_access_tokens(id,"userId","workspaceId",name,"tokenHash",hint,"expiresAt")
        VALUES($1,$2,$3,'Task review PAT',$4,'test',now()+interval '1 hour')`, [patId, f.owner.id, f.workspaceId, digest(randomUUID())])
      for (const person of [f.viewer, { ...f.who, credential: { kind: 'pat' as const, id: patId } }])
        await assert.rejects(() => f.send(input, person), error => error instanceof TaskReviewDenied && error.reason === 'not_owner_send')
      await pool.query('UPDATE "session" SET "expiresAt"=now()-interval \'1 second\' WHERE id=$1', [f.owner.sessionId])
      await assert.rejects(() => f.send(input), code('workspace_not_found'))
      await noPreparation(f); assert.equal(f.source.reads, 0)
    })

    await t.test('missing, foreign and mixed-version references never create comments or delivery plans', async t => {
      const f = await fixture(t), input = f.submission(), { reviewRef: _reference, ...missing } = input
      await assert.rejects(() => f.send(missing), z.ZodError)
      await assert.rejects(() => f.send({ ...input, reviewRef: { ...input.reviewRef, snapshotId: randomUUID() } }), code('workspace_not_found'))
      await assert.rejects(() => f.send({ ...input, reviewRef: { ...input.reviewRef, sourceVersion: '0'.repeat(64) } }), code('workspace_snapshot_outdated'))
      await assert.rejects(() => f.send(input, f.who, randomUUID()), code('workspace_not_found'))
      await assert.rejects(() => f.send({ ...input, comments: [{ ...input.comments[0]!, line: 99 }] }), code('workspace_review_anchor_invalid'))
      await noPreparation(f)
    })

    await t.test('exact retries and reordered equal submissions under new keys reuse the same comments, plan and message', async t => {
      const f = await fixture(t), input = f.submission({ comments: [
        { path: 'alpha.txt', line: 1, side: 'new', body: 'Fix alpha.' }, { path: 'beta.txt', line: 1, side: 'new', body: 'Fix beta.' },
      ] }), first = await f.send(input)
      await oneMessage(f, first, input)
      const original = await f.rows(), reads = f.source.reads
      const exact = await f.send(input)
      assert.equal(exact.body.submissionId, first.body.submissionId); assert.equal(exact.body.messageId, first.body.messageId)
      await assert.rejects(() => f.send({ ...input, note: 'Changed payload under the same key.' }), code('workspace_review_conflict'))
      const alias = await f.send({ ...input, comments: [...input.comments].reverse(), idempotencyKey: randomUUID() })
      assert.equal(alias.body.submissionId, first.body.submissionId); assert.equal(alias.body.agent.batchId, first.body.agent.batchId)
      assert.equal(alias.body.messageId, first.body.messageId); assert.equal(f.source.reads, reads)
      const saved = await f.rows()
      assert.deepEqual(saved.comments, original.comments); assert.deepEqual(saved.messages, original.messages)
      assert.equal(saved.batches.length, 1); assert.equal(saved.plans.length, 2)
      assert.ok(saved.plans.every(plan => plan.response.agent.batchId === first.body.agent.batchId))
    })

    await t.test('concurrent equal submissions have one canonical plan, one frozen comment and one real effect', async t => {
      const f = await fixture(t), input = f.submission()
      const outcomes = await Promise.allSettled([f.send(input), f.send({ ...input, idempotencyKey: randomUUID() })])
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason
      const results = outcomes.map(outcome => (outcome as PromiseFulfilledResult<Awaited<ReturnType<Fixture['send']>>>).value)
      assert.ok(results.every(result => result.body.state === 'sent'))
      assert.equal(results[0]!.body.submissionId, results[1]!.body.submissionId)
      assert.equal(results[0]!.body.messageId, results[1]!.body.messageId)
      const saved = await f.rows()
      assert.equal(saved.comments.length, 1); assert.equal(saved.batches.length, 1); assert.equal(saved.messages.length, 1)
      assert.equal(saved.plans.length, 2); assert.equal(saved.children.length, 0)
    })

    for (const failure of ['checkpoint-plan', 'github-child', 'github-plan-commit'] as const)
      await t.test(`${failure} SQL failure atomically rolls back comments, parent plan, child batches and receipts`, async t => {
        const f = await fixture(t, { pr: failure !== 'checkpoint-plan' }), input = f.submission()
        const name = 'task_send_fault_' + randomUUID().replaceAll('-', ''), table = failure === 'github-child'
          ? 'coding_workspace_review_batches' : 'coding_workspace_review_receipts'
        const condition = failure === 'github-child' ? "NEW.destination='github'" : "NEW.action='task_send'"
        await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          IF NEW."boardId"='${f.scope.boardId}' AND ${condition} THEN
            RAISE EXCEPTION 'task_send_prepare_fixture' USING ERRCODE='P0001';
          END IF; RETURN NEW; END $$`)
        await pool.query(failure === 'github-plan-commit'
          ? `CREATE CONSTRAINT TRIGGER ${name} AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${name}()`
          : `CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`)
        try { await assert.rejects(() => f.send(input), sqlFault); await noPreparation(f); assert.equal(f.source.reads, 0) }
        finally { await pool.query(`DROP TRIGGER ${name} ON ${table}`); await pool.query(`DROP FUNCTION ${name}()`) }
        await oneMessage(f, await f.send(input), input)
        assert.equal(f.posts().length, failure === 'checkpoint-plan' ? 0 : 1)
      })

    await t.test('a live line comment is scoped to its displayed worker and cannot start a repair', async t => {
      const f = await fixture(t, { http: true })
      await clientHttp(t, f)
      const draft = f.submission({ targetRunId: f.runId })
      assert.equal((await postSend(f.taskId, { ...draft, targetRunId: randomUUID() })).status, 409)
      assert.equal((await postSend(f.taskId, { ...draft, githubEvent: 'REQUEST_CHANGES' })).status, 400)
      await noPreparation(f)
    })

    await t.test('a PR diff can be sent to the worker without posting a GitHub review', async t => {
      const f = await fixture(t, { pr: true, http: true })
      const input = f.submission()
      delete input.githubEvent
      input.targetRunId = f.runId
      await clientHttp(t, f)
      const response = await postSend(f.taskId, input)
      await oneMessage(f, response, input)
      assert.equal(response.body.github, null)
      assert.deepEqual((await f.rows()).batches.map(row => row.destination), ['agent'])
      assert.equal(f.posts().length, 0)
      assert.equal((await postSend(f.taskId, { ...input, targetRunId: undefined, githubEvent: 'REQUEST_CHANGES' })).status, 409)
      assert.equal(f.posts().length, 0)
    })

    await t.test('both child plans and the full comment are durable before one native REQUEST_CHANGES and one Agent message', async t => {
      const f = await fixture(t, { pr: true }), input = f.submission()
      let observed = false
      f.state.beforePost = async () => {
        const saved = await f.rows()
        assert.equal(saved.plans.length, 1); assert.equal(saved.batches.length, 2); assert.equal(saved.comments.length, 1)
        assert.equal(saved.messages.length, 0); assert.equal(saved.children.length, 0); assert.equal(f.source.reads, 0)
        const plan = saved.plans[0]!.response, agent = saved.batches.find(row => row.destination === 'agent')!, native = saved.batches.find(row => row.destination === 'github')!
        assert.equal(agent.id, plan.agent.batchId); assert.equal(native.id, plan.github!.batchId)
        assert.equal(agent.state, 'prepared'); assert.equal(native.state, 'delivering')
        for (const batch of [agent, native]) {
          const evidence = (await pool.query('SELECT "sourceEvidence" FROM coding_workspace_review_batches WHERE id=$1', [batch.id])).rows[0]!.sourceEvidence
          assert.ok(evidence, 'both actual child prepare writes retain evidence before the first native effect')
          assert.equal(evidence.snapshotId, f.snapshot.id); assert.equal(evidence.sourceVersion, f.snapshot.revision.version)
          assert.equal(evidence.destination, batch.destination); assert.equal(evidence.fingerprint, batch.fingerprint)
          assert.equal(evidence.github.repositoryId, repositoryId); assert.equal(evidence.github.number, pullNumber)
          assert.equal(evidence.anchors.length, 1); assert.equal(evidence.anchors[0].commentId, saved.comments[0]!.id)
        }
        assert.deepEqual(agent.input.commentIds, native.input.commentIds)
        assert.equal(agent.input.agent!.note, input.note)
        assert.ok(native.input.native?.write.kind === 'github_review')
        assert.equal(native.input.native.write.event, 'REQUEST_CHANGES'); assert.equal(native.input.native.write.note, input.note)
        assert.equal(native.input.native.write.comments[0]!.body, input.comments[0]!.body)
        assert.equal(native.input.native.write.comments[0]!.anchor.sourceVersion, input.reviewRef.sourceVersion)
        observed = true
      }
      const result = await f.send(input)
      assert.equal(observed, true); await oneMessage(f, result, input)
      assert.equal(result.body.github?.state, 'accepted'); assert.equal(result.body.github!.delivery?.id, reviewId)
      assert.equal(f.posts().length, 1); assert.equal(f.posts()[0]!.body!.commit_id, f.headSha)
      assert.equal(f.posts()[0]!.body!.event, 'REQUEST_CHANGES')
      const again = await f.send({ ...input, idempotencyKey: randomUUID() })
      assert.equal(again.body.messageId, result.body.messageId); assert.equal(f.posts().length, 1)
      assert.equal((await f.rows()).messages.length, 1)
    })

    await t.test('unknown native outcome holds the Agent and explicit positive reconciliation resumes it without a second POST', async t => {
      const f = await fixture(t, { pr: true }), input = f.submission()
      f.state.throwAfterPost = true; f.state.visible = false
      const pending = await f.send(input)
      assert.equal(pending.status, 202); assert.equal(pending.body.state, 'pending')
      assert.equal(pending.body.github?.state, 'uncertain'); assert.equal(pending.body.agent.state, 'prepared')
      assert.equal(f.posts().length, 1); assert.equal(f.source.reads, 0)
      for (const value of [input, { ...input, idempotencyKey: randomUUID() }]) {
        const again = await f.send(value)
        assert.equal(again.body.submissionId, pending.body.submissionId); assert.equal(again.body.state, 'pending')
      }
      assert.equal((await f.rows()).messages.length, 0); assert.equal((await f.rows()).children.length, 0)
      assert.equal(f.posts().length, 1); assert.equal(f.source.reads, 0)
      f.state.visible = true; f.state.throwAfterPost = false
      const recovered = await f.send(input)
      await oneMessage(f, recovered, input)
      assert.equal(recovered.body.github?.state, 'accepted'); assert.equal(recovered.body.submissionId, pending.body.submissionId)
      assert.equal(f.posts().length, 1)
      assert.equal((await f.send(input)).body.messageId, recovered.body.messageId)
      assert.equal((await f.rows()).messages.length, 1)
    })

    await t.test('an explicit native mutation rejection is projected honestly and never starts the prepared Agent', async t => {
      const f = await fixture(t, { pr: true }), input = f.submission()
      f.state.mutationStatus = 403
      const rejected = await f.send(input)
      assert.equal(rejected.status, 403); assert.equal(rejected.body.state, 'rejected')
      assert.equal(rejected.body.error, 'github_permission'); assert.equal(rejected.body.reason, 'github_permission')
      assert.equal(rejected.body.github?.state, 'rejected'); assert.equal(rejected.body.agent.state, 'prepared')
      assert.equal(rejected.body.messageId, undefined); assert.equal(rejected.body.attempt, undefined)
      assert.equal(f.posts().length, 1); assert.equal(f.source.reads, 0)
      const again = await f.send(input)
      assert.equal(again.body.submissionId, rejected.body.submissionId); assert.equal(again.body.state, 'rejected')
      assert.equal(again.status, 403); assert.equal(again.body.error, 'github_permission'); assert.equal(again.body.reason, 'github_permission')
      const saved = await f.rows()
      assert.equal(saved.messages.length, 0); assert.equal(saved.children.length, 0)
      assert.equal(saved.operations.length, 1); assert.equal(saved.operations[0]!.status, 'failed')
      assert.equal(f.posts().length, 1); assert.equal(f.source.reads, 0)
    })

    await t.test('self-authored REQUEST_CHANGES receives a terminal 422 refusal and replay never posts again or starts the Agent', async t => {
      for (const mode of ['json', 'empty', 'broken'] as const) await t.test(mode, async t => {
        const f = await fixture(t, { pr: true }), input = f.submission()
        const message = 'Can not request changes on your own pull request'
        f.state.pullAuthorId = tokens.get(f.owner.id)!.githubAccountId
        f.state.mutationStatus = 422
        f.state.mutationBodyMode = mode
        f.state.mutationBody = { message: 'Validation Failed', errors: [{ resource: 'PullRequestReview', code: 'custom', message }],
          documentation_url: 'https://docs.github.com/rest/pulls/reviews#create-a-review-for-a-pull-request', status: '422' }
        const rejected = await f.send(input)
        assert.equal(rejected.status, 409); assert.equal(rejected.body.state, 'rejected')
        assert.equal(rejected.body.error, 'workspace_review_github_unavailable')
        assert.equal(rejected.body.github?.state, 'rejected'); assert.equal(rejected.body.github?.reason, 'target_unavailable')
        assert.equal(rejected.body.github?.delivery, null); assert.equal(rejected.body.agent.state, 'prepared')
        assert.equal(rejected.body.messageId, undefined); assert.equal(rejected.body.attempt, undefined)
        assert.equal(f.posts().length, 1); assert.equal(f.posts()[0]!.body!.event, 'REQUEST_CHANGES')
        assert.equal(f.posts()[0]!.body!.commit_id, f.headSha); assert.equal(f.source.reads, 0)
        assert.equal(f.state.receipt, null); assert.equal(f.state.inline.length, 0)
        const again = await f.send(input)
        assert.equal(again.status, 409); assert.equal(again.body.state, 'rejected')
        assert.equal(again.body.submissionId, rejected.body.submissionId)
        assert.equal(again.body.github?.batchId, rejected.body.github!.batchId)
        assert.equal(again.body.github?.state, 'rejected'); assert.equal(again.body.github?.reason, 'target_unavailable')
        assert.equal(again.body.agent.batchId, rejected.body.agent.batchId); assert.equal(again.body.agent.state, 'prepared')
        assert.equal(again.body.messageId, undefined); assert.equal(again.body.attempt, undefined)
        assert.ok(!JSON.stringify([rejected.body, again.body]).includes(message), 'the raw provider error body is never projected')
        const saved = await f.rows()
        assert.equal(saved.comments.length, 1); assert.equal(saved.plans.length, 1); assert.equal(saved.batches.length, 2)
        assert.equal(saved.batches.find(row => row.destination === 'github')!.state, 'rejected')
        assert.equal(saved.batches.find(row => row.destination === 'agent')!.state, 'prepared')
        assert.equal(saved.operations.length, 1); assert.equal(saved.operations[0]!.status, 'failed')
        assert.equal(saved.operations[0]!.receipt, null)
        assert.equal(saved.messages.length, 0); assert.equal(saved.children.length, 0)
        assert.equal(f.posts().length, 1); assert.equal(f.source.reads, 0)
      })
    })

    await t.test('native acceptance followed by actual worktree drift produces durable partial success without sending the Agent', async t => {
      const f = await fixture(t, { pr: true }), input = f.submission()
      f.state.afterPost = () => writeFile(join(f.worktree, 'alpha.txt'), 'a different source after native acceptance\nstable\n')
      const partial = await f.send(input)
      assert.equal(partial.status, 409); assert.equal(partial.body.state, 'partial')
      assert.equal(partial.body.github?.state, 'accepted'); assert.equal(partial.body.agent.state, 'rejected')
      assert.equal(partial.body.agent.reason, 'source_changed'); assert.equal(partial.body.messageId, undefined)
      assert.equal(partial.body.attempt, undefined); assert.equal(f.posts().length, 1); assert.equal(f.source.reads, 1)
      for (const value of [input, { ...input, idempotencyKey: randomUUID() }]) {
        const again = await f.send(value)
        assert.equal(again.body.state, 'partial'); assert.equal(again.body.submissionId, partial.body.submissionId)
        assert.equal(again.body.github?.batchId, partial.body.github!.batchId)
      }
      const saved = await f.rows()
      assert.equal(saved.messages.length, 0); assert.equal(saved.children.length, 0); assert.equal(saved.batches.length, 2)
      assert.equal(saved.operations.length, 1); assert.equal(saved.operations[0]!.status, 'succeeded')
      assert.equal(f.posts().length, 1); assert.equal(f.source.reads, 1)
    })

    await t.test('real HTTP and BetterAuth submit a frozen checkpoint exactly once', async t => {
      const f = await fixture(t, { http: true }), input = f.submission(), http = await clientHttp(t, f)
      const first = await postSend(f.taskId, input)
      assert.equal(first.status, 200); assert.equal(first.body.state, 'sent')
      await oneMessage(f, first, input)
      assert.equal(first.body.github, null); assert.deepEqual(http.wire[0]!.input, input)
      const saved = await f.rows()
      assert.equal(first.body.submissionId, saved.plans[0]!.response.id)
      assert.equal(first.body.agent.batchId, saved.batches[0]!.id)
      const again = await postSend(f.taskId, input)
      assert.equal(again.status, 200); assert.equal(again.body.state, 'sent')
      assert.equal(again.body.submissionId, first.body.submissionId)
      assert.equal((await f.rows()).messages.length, 1)
      assert.equal((await postSend(f.taskId, { ...input, note: 'Different feedback under the original key.' })).status, 409)
      assert.equal((await postSend(f.taskId, { ...input, reviewRef: { ...input.reviewRef, sourceVersion: '0'.repeat(64) } })).status, 409)
      assert.equal(http.wire.length, 4); assert.equal(f.providerRequests().length, 0)
      assert.deepEqual((await f.rows()).messages, saved.messages)
    })

    await t.test('the HTTP route keeps the original semantic plan across a new key and one real native POST', async t => {
      const f = await fixture(t, { pr: true, http: true }), http = await clientHttp(t, f)
      const input = f.submission({ comments: [
        { path: 'alpha.txt', line: 1, side: 'new', body: 'Fix alpha through HTTP.' },
        { path: 'beta.txt', line: 1, side: 'new', body: 'Fix beta through HTTP.' },
      ] })
      const first = await postSend(f.taskId, input)
      assert.equal(first.status, 200); assert.equal(first.body.state, 'sent')
      await oneMessage(f, first, input)
      assert.equal(first.body.github?.delivery?.id, reviewId, 'large native IDs stay strings')
      const alias = { ...input, comments: [...input.comments].reverse(), idempotencyKey: randomUUID() }
      const replay = await postSend(f.taskId, alias)
      assert.equal(replay.status, 200); assert.equal(replay.body.state, 'sent')
      assert.equal(replay.body.submissionId, first.body.submissionId)
      assert.equal(replay.body.agent.batchId, first.body.agent.batchId)
      assert.equal(replay.body.github?.batchId, first.body.github?.batchId)
      const saved = await f.rows()
      assert.equal(saved.messages.length, 1); assert.equal(saved.plans.length, 2); assert.equal(saved.batches.length, 2)
      assert.equal(f.posts().length, 1)
      assert.equal(f.providerRequests().filter(row => row.method === 'POST').length, 1)
      assert.equal(http.wire.length, 2)
    })

    await t.test('a real lost native response stays pending and positive readback completes without a second POST', async t => {
      const f = await fixture(t, { pr: true, http: true }), input = f.submission(), http = await clientHttp(t, f)
      f.state.throwAfterPost = true; f.state.visible = false
      const pending = await postSend(f.taskId, input)
      assert.equal(pending.status, 202); assert.equal(pending.body.state, 'pending')
      assert.equal(http.wire[0]!.status, 202); assert.equal(pending.body.github?.state, 'uncertain')
      assert.equal(pending.body.agent.state, 'prepared'); assert.equal((await f.rows()).messages.length, 0)
      assert.equal((await postSend(f.taskId, input)).body.state, 'pending')
      assert.equal(f.posts().length, 1); assert.equal(f.source.reads, 0)
      f.state.visible = true; f.state.throwAfterPost = false
      const recovered = await postSend(f.taskId, input)
      assert.equal(recovered.status, 200); assert.equal(recovered.body.state, 'sent')
      await oneMessage(f, recovered, input)
      assert.equal(recovered.body.submissionId, pending.body.submissionId)
      assert.equal(recovered.body.github?.state, 'accepted'); assert.equal(http.wire.length, 3)
      assert.equal(f.providerRequests().filter(row => row.method === 'POST').length, 1)
      assert.equal((await f.rows()).operations[0]!.status, 'succeeded')
    })

    await t.test('the HTTP route retains a durable native 403 and its replay never becomes a bare denial or sends the Agent', async t => {
      const f = await fixture(t, { pr: true, http: true }), input = f.submission(), http = await clientHttp(t, f)
      f.state.mutationStatus = 403
      const first = await postSend(f.taskId, input)
      assert.equal(first.status, 403); assert.equal(first.body.reason, 'github_permission')
      assert.equal(http.wire[0]!.status, 403); assert.equal(first.body.state, 'rejected')
      assert.equal(first.body.github?.reason, 'authorization_changed'); assert.equal(first.body.agent.state, 'prepared')
      const again = await postSend(f.taskId, input)
      assert.equal(again.status, 403); assert.equal(again.body.reason, 'github_permission')
      assert.equal(again.body.submissionId, first.body.submissionId)
      assert.equal(again.body.github?.batchId, first.body.github?.batchId)
      const saved = await f.rows()
      assert.equal(saved.messages.length, 0); assert.equal(saved.children.length, 0)
      assert.equal(saved.operations.length, 1); assert.equal(saved.operations[0]!.status, 'failed')
      assert.equal(f.providerRequests().filter(row => row.method === 'POST').length, 1)
      assert.equal(http.wire.length, 2); assert.equal(f.source.reads, 0)
    })

    await t.test('the HTTP route preserves a real partial result after native acceptance and worktree drift', async t => {
      const f = await fixture(t, { pr: true, http: true }), input = f.submission(), http = await clientHttp(t, f)
      f.state.afterPost = () => writeFile(join(f.worktree, 'alpha.txt'), 'source changed after the real native POST\nstable\n')
      const result = await postSend(f.taskId, input)
      assert.equal(result.status, 409); assert.equal(result.body.state, 'partial')
      assert.equal(http.wire[0]!.status, 409); assert.equal(result.body.github?.state, 'accepted')
      assert.equal(result.body.agent.state, 'rejected'); assert.equal(result.body.agent.reason, 'source_changed')
      assert.equal(result.body.messageId, undefined); assert.equal(result.body.attempt, undefined)
      assert.equal((await f.rows()).messages.length, 0); assert.equal(f.providerRequests().filter(row => row.method === 'POST').length, 1)
      assert.equal((await postSend(f.taskId, input)).body.state, 'partial')
      assert.equal(f.posts().length, 1); assert.equal(http.wire.length, 2)
    })

    await t.test('a real publication change after preparation returns blocked with both original prepared batches', async t => {
      const f = await fixture(t, { pr: true, http: true }), input = f.submission(), http = await clientHttp(t, f)
      let changed = false
      f.state.beforeRepositoryRead = async () => {
        if (changed || (await f.rows()).plans.length === 0) return
        changed = true
        await pool.query('UPDATE run_publications SET "pullRequest"=$2 WHERE "runId"=$1',
          [f.runId, { url: `https://github.com/${fullName}/pull/${pullNumber + 1}` }])
      }
      const result = await postSend(f.taskId, input)
      assert.equal(changed, true); assert.equal(result.status, 409); assert.equal(result.body.state, 'blocked')
      assert.equal(http.wire[0]!.status, 409); assert.equal(result.body.error, 'workspace_snapshot_outdated')
      assert.equal(result.body.agent.state, 'prepared'); assert.equal(result.body.github?.state, 'prepared')
      const saved = await f.rows()
      assert.equal(saved.plans.length, 1); assert.equal(saved.batches.length, 2); assert.equal(saved.messages.length, 0)
      assert.equal(saved.operations.length, 0); assert.equal(f.providerRequests().filter(row => row.method === 'POST').length, 0)
    })

    await t.test('real teammate, owner PAT, foreign workspace and expired session refusals create no feedback effects', async t => {
      const f = await fixture(t, { http: true }), input = f.submission(), http = await clientHttp(t, f)
      http.state.authorization = 'Bearer ' + await http.sessionToken(f.member)
      const memberRes = await postSend(f.taskId, input)
      assert.equal(memberRes.status, 403); assert.equal(memberRes.body.error, 'not_owner_send')
      const pat = 'mkp_' + randomBytes(32).toString('base64url')
      await pool.query(`INSERT INTO personal_access_tokens(id,"userId","workspaceId",name,"tokenHash",hint,"expiresAt",scopes)
        VALUES($1,$2,$3,'HTTP Task review PAT',$4,'test',now()+interval '1 hour',$5)`,
        [randomUUID(), f.owner.id, f.workspaceId, digest(pat), ['legacy:full']])
      http.state.authorization = 'Bearer ' + pat
      const patRes = await postSend(f.taskId, input)
      assert.equal(patRes.status, 403); assert.equal(patRes.body.error, 'not_owner_send')
      http.state.authorization = 'Bearer ' + await http.sessionToken(f.owner); http.state.workspaceId = randomUUID()
      assert.equal((await postSend(f.taskId, input)).status, 404)
      http.state.workspaceId = f.workspaceId
      await pool.query('UPDATE "session" SET "expiresAt"=now()-interval \'1 second\' WHERE id=$1', [f.owner.sessionId])
      assert.equal((await postSend(f.taskId, input)).status, 401)
      await noPreparation(f); assert.equal(http.wire.length, 4)
      assert.deepEqual(http.wire.map(row => row.status), [403, 403, 404, 401])
    })

    await t.test('losing the public HTTP response does not auto-retry and an explicit replay returns the committed message', async t => {
      const f = await fixture(t, { http: true }), input = f.submission(), http = await clientHttp(t, f)
      http.state.loseResponse = true
      await assert.rejects(postSend(f.taskId, input), TypeError)
      assert.equal(http.wire.length, 1); assert.equal(http.wire[0]!.status, 200)
      const saved = await f.rows(); assert.equal(saved.messages.length, 1); assert.equal(saved.plans.length, 1)
      http.state.loseResponse = false
      const replay = await postSend(f.taskId, input)
      assert.equal(replay.status, 200); assert.equal(replay.body.state, 'sent')
      assert.equal(replay.body.messageId, saved.messages[0]!.id)
      assert.equal(replay.body.submissionId, saved.plans[0]!.response.id)
      assert.deepEqual((await f.rows()).messages, saved.messages)
      assert.equal(http.wire.length, 2); assert.equal(f.providerRequests().length, 0)
    })
  } finally {
    mock.restoreAll()
    await githubHttp.close()
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
    await dropTestDatabase(admin, database, pool, appPool, workspacePool)
    await admin.end()
    await rm(directory, { recursive: true, force: true })
  }
})

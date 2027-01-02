import 'server-only'
import { isDeepStrictEqual } from 'node:util'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { agentRuns } from '@/lib/db/schema'
import { normalizeRepository } from '@mikka/protocol/repository'
import { CodingWorkspaceError, workspacePath } from '@mikka/protocol/coding-workspace'
import { WORKSPACE_DIFF_MAX_BLOB_BYTES, WorkspaceReviewError, type DiffSnapshot,
  type DiffFileMetadata, type DiffSourceAccess, type TaskReviewNativeRef } from '@mikka/protocol/coding-workspace-review'
import { githubRepositoryReadCredential, GitHubAccessError } from '../../github/user-access'
import { githubRepository } from '../../github/run-pull-request'
import { CloudServiceError } from '../../cloud-services/errors'
import { remainingRequestBudget, type RequestBudget } from '../../request-budget'
import type { ReviewScope } from './authority'
import type { ExternalDiffProvider } from './service'
import { manifestRevision } from './store'
import { buildDiffFilePatch, diffDigest, gitBlobHash } from './patch'
import { buildGitHubFilePatch, buildNativeGitHubFilePatch, type NativeFilePatch } from './github-patch'
import type { Masker } from '../../secrets/mask'
import { buildGitHubManifest, parseGitHubTree, type GitHubNativeFile } from './github-manifest'
import { GitHubDiffClient } from './github-api'
import { readGitHubPullState, readGitHubPullSummary, readGitHubPullSummaries, type GitHubPullSummary } from './github-state'

const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
const id = z.union([z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String), z.string().regex(/^[1-9]\d{0,39}$/)])
const commitSchema = z.object({ sha, tree: z.object({ sha }) })
const pullSchema = z.object({ number: z.number().int().positive(), html_url: z.string(),
  state: z.enum(['open', 'closed']), merged: z.boolean(), changed_files: z.number().int().nonnegative(),
  base: z.object({ sha, repo: z.object({ id, full_name: z.string() }) }), head: z.object({ sha }) })
type Pull = z.infer<typeof pullSchema>
export type GitHubPullGrant = { client: GitHubDiffClient; repositoryId: string; path: string; fullName: string }
const nativeSchema = z.object({ filename: workspacePath.refine(Boolean), previous_filename: workspacePath.optional(),
  status: z.enum(['added', 'removed', 'modified', 'renamed']), sha,
  additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative(), patch: z.string().optional() })
type Association = { number: number; factory?: DiffSnapshot['factory'] }
const unavailable = () => new WorkspaceReviewError('workspace_snapshot_unavailable')
const outdated = () => new WorkspaceReviewError('workspace_snapshot_outdated')
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw unavailable()
  return parsed.data
}
function checkBudget(budget: RequestBudget) {
  try { remainingRequestBudget(budget) } catch (cause) { throw new WorkspaceReviewError('workspace_review_github_unavailable', { cause }) }
}
async function tree(grant: GitHubPullGrant, commit: string) {
  const value = parse(commitSchema, (await grant.client.get(`${grant.path}/git/commits/${commit}`, 512 * 1024)).value)
  if (value.sha !== commit) throw unavailable()
  return parseGitHubTree((await grant.client.get(`${grant.path}/git/trees/${value.tree.sha}?recursive=1`, 7 * 1024 * 1024)).value, value.tree.sha)
}
function nativeFiles(value: unknown, page: number): { file: GitHubNativeFile; patch: string | null }[] {
  const files = parse(z.array(nativeSchema).max(100), value)
  return files.map(file => ({ file: { path: file.filename, previousPath: file.previous_filename ?? null,
    status: file.status, sha: file.sha, additions: file.additions, deletions: file.deletions,
    patchSha256: file.patch === undefined ? null : diffDigest(file.patch), page }, patch: file.patch ?? null }))
}
export async function readGitHubPull(grant: GitHubPullGrant, number: number): Promise<Pull> {
  const value = parse(pullSchema, (await grant.client.get(`${grant.path}/pulls/${number}`, 512 * 1024)).value)
  if (value.number !== number || value.base.repo.id !== grant.repositoryId
    || value.base.repo.full_name.toLowerCase() !== grant.fullName.toLowerCase()
    || value.html_url.toLowerCase() !== `https://github.com/${grant.fullName}/pull/${number}`.toLowerCase()) throw unavailable()
  return value
}
async function blob(grant: GitHubPullGrant, object: string | null, size: number | null | undefined): Promise<Buffer | null> {
  if (object === null) return null
  if (size === null || size === undefined || size > WORKSPACE_DIFF_MAX_BLOB_BYTES) throw unavailable()
  const value = parse(z.object({ sha, size: z.number().int().nonnegative(), encoding: z.literal('base64'), content: z.string() }),
    (await grant.client.get(`${grant.path}/git/blobs/${object}`, Math.ceil(WORKSPACE_DIFF_MAX_BLOB_BYTES / 3) * 4 + 32 * 1024)).value)
  const content = value.content.replace(/[\r\n]/g, ''), bytes = Buffer.from(content, 'base64')
  if (value.sha !== object || value.size !== size || bytes.length !== size || bytes.toString('base64') !== content
    || gitBlobHash(bytes, object) !== object) throw unavailable()
  return bytes
}
type PullFileReference = Pick<TaskReviewNativeRef, 'number' | 'headSha' | 'baseSha'>
async function fileMaterial(grant: GitHubPullGrant, file: DiffFileMetadata, reference?: PullFileReference) {
  if (file.github?.repositoryId !== grant.repositoryId) throw unavailable()
  if ([file.oldMode, file.newMode].some(mode => mode !== null && !['100644', '100755'].includes(mode)))
    return { unavailable: 'unavailable' as const }
  if ([file.oldSize, file.newSize].some(size => size != null && size > WORKSPACE_DIFF_MAX_BLOB_BYTES))
    return { unavailable: 'too_large' as const }
  let nativePatch: string | null = null
  if (reference) {
    if (!file.github?.page) throw unavailable()
    const entries = nativeFiles((await grant.client.get(`${grant.path}/pulls/${reference.number}/files?per_page=100&page=${file.github.page}`)).value, file.github.page)
    const matches = entries.filter(entry => entry.file.path === file.path), selected = matches[0]
    if (matches.length !== 1 || !selected || selected.file.sha !== (file.newBlob ?? file.oldBlob)
      || selected.file.previousPath !== file.previousPath || (selected.file.status === 'removed' ? 'deleted' : selected.file.status) !== file.status
      || selected.file.patchSha256 !== file.github.patchSha256) throw outdated()
    nativePatch = selected.patch
  }
  const [before, after] = await together([blob(grant, file.oldBlob, file.oldSize), blob(grant, file.newBlob, file.newSize)])
  if (reference) {
    const current = await readGitHubPull(grant, reference.number)
    if (current.head.sha !== reference.headSha || current.base.sha !== reference.baseSha) throw outdated()
  }
  checkBudget(grant.client.budget)
  return { before: before!, after: after!, nativePatch }
}

/** The same full blob/patch proof used by archived files, without allocating
 * a snapshot or treating an unpersisted UUID as source identity. */
export async function readNativeGitHubFile(grant: GitHubPullGrant, reference: TaskReviewNativeRef,
  sourceVersion: string, file: DiffFileMetadata, mask: Masker): Promise<NativeFilePatch> {
  if (reference.repositoryId !== grant.repositoryId) throw unavailable()
  const material = await fileMaterial(grant, file, reference)
  if (material.unavailable !== undefined) return { sourceVersion, file, format: material.unavailable, patch: null, hunks: [] }
  return buildNativeGitHubFilePatch({ sourceVersion, file, ...material }, mask)
}
async function together<T>(promises: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(promises)
  const failed = results.find(result => result.status === 'rejected')
  if (failed?.status === 'rejected') throw failed.reason
  return results.map(result => (result as PromiseFulfilledResult<T>).value)
}
function publishedNumber(value: unknown, key: string): number {
  const url = value && typeof value === 'object' && 'url' in value ? value.url : null
  const match = typeof url === 'string' ? /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/.exec(url) : null
  if (!match || `v2/github.com/${match[1]!.toLowerCase()}` !== key || !Number.isSafeInteger(Number(match[2]))) throw unavailable()
  return Number(match[2])
}
function candidateRepository(value: string): string {
  try {
    if (value.startsWith('v2/')) { githubRepository(value); return value }
    return normalizeRepository(/^[\w.-]+\/[\w.-]+$/.test(value) ? `https://github.com/${value}.git` : value).key
  // error-cause: repository parsing errors can include a credential-bearing remote URL.
  } catch { throw unavailable() }
}

const dialect = new PgDialect()

/** Resolve only this Run's host publication, or its original Factory
 * candidate. A Task's newest PR or newest candidate is not this Run's source. */
export async function associatedGitHubPull(database: Pick<Pool, 'query'>, scope: ReviewScope): Promise<Association> {
  if (!scope.taskId) throw unavailable()
  const { runId, ownerId, repositoryKey: canonicalKey } = scope.identity
  const directStmt = dialect.sqlToQuery(sql`SELECT p."pullRequest" FROM run_publications p
    JOIN ${agentRuns} r ON r.id=p."runId" AND r."userId"=p."userId" AND r."issueId"=p."issueId"
    WHERE r.id=${runId} AND r."userId"=${ownerId} AND r."issueId"=${scope.taskId} AND p."remoteKey"=${canonicalKey} AND p.status='published'`)
  const relatedStmt = dialect.sqlToQuery(sql`WITH related AS (
      SELECT c.* FROM factory_candidates c WHERE c."runId"=${runId}
      UNION SELECT c.* FROM factory_attempts a JOIN factory_candidates c ON c.id=a."candidateId" AND c."taskId"=a."taskId" WHERE a."runId"=${runId}
    ) SELECT c.id,c."taskId",c."runId",c.sha,c.kind,c.repository,p."pullRequest",
      EXISTS(SELECT 1 FROM improvement_skill_candidates s WHERE s."candidateId"=c.id) AS skill
    FROM related c JOIN factory_tasks t ON t.id=c."taskId" AND t."userId"=${ownerId} AND t."issueId"=${scope.taskId}
    JOIN ${agentRuns} producer ON producer.id=c."runId" AND producer."userId"=t."userId" AND producer."issueId"=t."issueId"
    LEFT JOIN run_publications p ON p."runId"=producer.id AND p."userId"=producer."userId" AND p."issueId"=t."issueId"
      AND p."remoteKey"=${canonicalKey} AND p.status='published'`)
  const [direct, related] = await Promise.all([
    database.query<{ pullRequest: unknown }>(directStmt.sql, directStmt.params),
    database.query<{ id: string; taskId: string; runId: string; sha: string | null; kind: string; repository: string;
      pullRequest: unknown; skill: boolean }>(relatedStmt.sql, relatedStmt.params),
  ])
  if (direct.rows.length > 1 || related.rows.length > 1) throw unavailable()
  const candidate = related.rows[0]
  const number = direct.rows[0] ? publishedNumber(direct.rows[0].pullRequest, canonicalKey) : undefined
  if (!candidate) {
    if (!number) throw unavailable()
    return { number }
  }
  if (candidate.skill || candidate.kind !== 'repository' || !sha.safeParse(candidate.sha).success
    || candidateRepository(candidate.repository) !== canonicalKey) throw unavailable()
  const candidateNumber = publishedNumber(candidate.pullRequest, canonicalKey)
  if (number !== undefined && number !== candidateNumber) throw unavailable()
  return { number: candidateNumber, factory: { taskId: candidate.taskId, candidateId: candidate.id,
    producerRunId: candidate.runId, sha: candidate.sha! } }
}

/** Complete immutable PR evidence, without an archive or a write credential.
 * The caller supplies its verified viewer grant and rechecks the original
 * host association under its final authority lease. PR base tip and actual
 * diff merge-base remain distinct throughout this proof. */
export async function readGitHubPullManifest(grant: GitHubPullGrant, repoId: string, associated: Association,
  budget: RequestBudget, expected?: { headSha: string; baseSha: string }) {
  checkBudget(budget)
  const current = await readGitHubPull(grant, associated.number), headSha = current.head.sha
  if ((associated.factory && associated.factory.sha !== headSha)
    || (expected && (headSha !== expected.headSha || current.base.sha !== expected.baseSha))) throw outdated()
  if (current.changed_files > 3000) throw new CodingWorkspaceError('workspace_limit_exceeded')
  const comparison = parse(z.object({ base_commit: z.object({ sha }), merge_base_commit: z.object({ sha }) }),
    (await grant.client.get(`${grant.path}/compare/${current.base.sha}...${headSha}?per_page=1`, 4 * 1024 * 1024)).value)
  if (comparison.base_commit.sha !== current.base.sha) throw unavailable()
  const baseSha = comparison.merge_base_commit.sha, pages = Math.max(1, Math.ceil(current.changed_files / 100))
  const files: GitHubNativeFile[] = []
  for (let page = 1; page <= pages; page++) {
    const result = await grant.client.get(`${grant.path}/pulls/${associated.number}/files?per_page=100&page=${page}`)
    const entries = nativeFiles(result.value, page)
    if (entries.length !== Math.min(100, current.changed_files - (page - 1) * 100)
      || result.next !== (page < pages)) throw unavailable()
    files.push(...entries.map(entry => entry.file))
  }
  const [before, after] = await together([tree(grant, baseSha), tree(grant, headSha)])
  const manifest = buildGitHubManifest({ repoId, repositoryId: grant.repositoryId, baseSha, headSha,
    before: before!, after: after!, nativeFiles: files })
  const last = await readGitHubPull(grant, associated.number)
  if (last.head.sha !== headSha || last.base.sha !== current.base.sha || last.changed_files !== current.changed_files) throw outdated()
  checkBudget(budget)
  const sourceAccess: DiffSourceAccess = { kind: 'github', repositoryId: grant.repositoryId, pullRequestNumber: associated.number,
    pullRequestBaseSha: current.base.sha, manifestComplete: true }
  return { revision: manifestRevision('pull_request', baseSha, headSha, null, manifest, sourceAccess), files: manifest, sourceAccess,
    pullRequest: { number: associated.number, url: `https://github.com/${grant.fullName}/pull/${associated.number}`,
      headSha, baseSha: current.base.sha, state: current.merged ? 'merged' as const : current.state },
    ...(associated.factory ? { factory: associated.factory } : {}) }
}

export function mapGitHubAccessError(error: unknown): never {
  if (error instanceof GitHubAccessError) {
    throw new WorkspaceReviewError(['githubUnavailable', 'githubNotConfigured'].includes(error.code)
      ? 'workspace_review_github_unavailable' : 'workspace_review_github_forbidden', { cause: error })
  }
  if (error instanceof CloudServiceError) {
    throw new WorkspaceReviewError(error.code === 'cloud_unavailable'
      ? 'workspace_review_github_unavailable' : 'workspace_review_github_forbidden', { cause: error })
  }
  if (error instanceof CodingWorkspaceError || error instanceof WorkspaceReviewError) throw error
  // error-cause: credential provider failures can contain tokens or raw provider bodies.
  throw new WorkspaceReviewError('workspace_review_github_unavailable')
}

/** Each HTTP request creates its own provider bound to the actual viewer.
 * The Run owner is used only for immutable publication lookup, never tokens. */
export function githubDiffProvider(database: Pool, userId: string, signal?: AbortSignal): ExternalDiffProvider & {
  pullSummaries(scope: ReviewScope, numbers: readonly number[]): Promise<Map<number, GitHubPullSummary>>
} {
  const budget: RequestBudget = { deadline: Date.now() + 30_000, signal }
  const credentials = new Map<string, Promise<GitHubPullGrant>>()
  const observations = new Map<string, { stale: boolean }>()
  const access = (scope: ReviewScope) => {
    checkBudget(budget)
    const key = scope.identity.repositoryKey
    let pending = credentials.get(key)
    if (!pending) {
      pending = (async () => {
        try {
          const credential = await githubRepositoryReadCredential(userId, key, budget)
          const repo = githubRepository(key)
          return { client: new GitHubDiffClient(credential.token, budget), repositoryId: credential.repository.id,
            path: repo.path, fullName: credential.repository.fullName }
        } catch (error) { mapGitHubAccessError(error) }
      })()
      credentials.set(key, pending)
    }
    return pending
  }
  type Access = Awaited<ReturnType<typeof access>>
  async function pull(grant: Access, number: number): Promise<Pull> {
    return readGitHubPull(grant, number)
  }
  const verify: ExternalDiffProvider['verify'] = async (scope, snapshot) => {
    const grant = await access(scope)
    if (snapshot.sourceAccess?.repositoryId !== grant.repositoryId) throw new WorkspaceReviewError('workspace_review_github_forbidden')
    let stale = false
    if (snapshot.pullRequest) {
      const associated = await associatedGitHubPull(database, scope)
      if (associated.number !== snapshot.pullRequest.number || !isDeepStrictEqual(associated.factory, snapshot.factory)) throw outdated()
      const current = await pull(grant, snapshot.pullRequest.number)
      stale = current.head.sha !== snapshot.revision.headSha || current.base.sha !== snapshot.pullRequest.baseSha
    } else if (snapshot.revision.source !== 'commit') throw unavailable()
    observations.set(snapshot.id, { stale })
    return { isStale: stale }
  }
  return {
    verify,
    async pullState(scope, snapshot) { return readGitHubPullState(await access(scope), snapshot) },
    async pullSummary(scope, number) { return readGitHubPullSummary(await access(scope), number) },
    async pullSummaries(scope, numbers) { return readGitHubPullSummaries(await access(scope), numbers) },
    async capture(scope, selection) {
      const grant = await access(scope)
      if (selection.source === 'pull_request') {
        const associated = await associatedGitHubPull(database, scope)
        const captured = await readGitHubPullManifest(grant, scope.identity.repoId, associated, budget)
        if (!isDeepStrictEqual(await associatedGitHubPull(database, scope), associated)) throw outdated()
        checkBudget(budget)
        return captured
      }
      const { baseSha, headSha } = selection
      const sourceAccess: DiffSourceAccess = { kind: 'github', repositoryId: grant.repositoryId, manifestComplete: true }
      const [before, after] = await together([tree(grant, baseSha), tree(grant, headSha)])
      const manifest = buildGitHubManifest({ repoId: scope.identity.repoId, repositoryId: grant.repositoryId, baseSha, headSha,
        before: before!, after: after! })
      checkBudget(budget)
      return { revision: manifestRevision(selection.source, baseSha, headSha, null, manifest, sourceAccess), files: manifest, sourceAccess }
    },
    async file(scope, snapshot, file, mask) {
      const grant = await access(scope)
      if (!observations.has(snapshot.id)) await verify(scope, snapshot)
      if (snapshot.sourceAccess?.repositoryId !== grant.repositoryId || file.github?.repositoryId !== grant.repositoryId) throw unavailable()
      if (snapshot.pullRequest && observations.get(snapshot.id)?.stale) throw outdated()
      const empty = (format: 'unavailable' | 'too_large') => ({ snapshotId: snapshot.id, sourceVersion: snapshot.revision.version,
        file, format, patch: null, hunks: [] })
      if (snapshot.pullRequest && (!snapshot.revision.headSha || !snapshot.pullRequest.baseSha)) throw unavailable()
      const material = await fileMaterial(grant, file, snapshot.pullRequest
        ? { number: snapshot.pullRequest.number, headSha: snapshot.revision.headSha!, baseSha: snapshot.pullRequest.baseSha! } : undefined)
      if (material.unavailable !== undefined) return empty(material.unavailable)
      const input = { snapshotId: snapshot.id, sourceVersion: snapshot.revision.version, file, before: material.before, after: material.after }
      return snapshot.pullRequest ? buildGitHubFilePatch({ ...input, nativePatch: material.nativePatch }, mask) : buildDiffFilePatch(input, mask)
    },
  }
}

import { z } from 'zod'
import { pullRequestBody } from '@mikka/protocol/orchestrator'
import { normalizeRepository } from '@mikka/protocol/repository'
import { bodyWithPublicationEvidence, factoryPullRequestText, validPublicationEvidence, type PublicationEvidence } from '@/lib/captures/publication-contract'
import { maskCredentials } from '@/lib/secrets/mask'
import { readReviewChecks } from './review-checks'
import { validPublicationBranch } from '@/lib/run-publication-policy'
import { pullRequestTitlePrefix } from '@/lib/code-review/settings-contract'

import { PublicationError, type PublicationErrorCode, type PublishedPullRequest } from '@/lib/run-publication-result'
export { PublicationError, PUBLICATION_ERRORS, type PublicationErrorCode, type PublishedPullRequest } from '@/lib/run-publication-result'

/** What the person's own token reads back about the repository; never a token. */
interface GitHubRepositoryBinding {
  repositoryId: number
  githubAccountId: string | null
  defaultBranch: string
}
type Options = {
  remoteKey: string
  /** The run owner's own GitHub user token (lib/github/user-access.ts), and the GitHub account it must belong to. */
  token: string
  githubAccountId?: string
  /** Host-issued cloud installation authority. Never read from agent-supplied publication input. */
  installationId?: string
  fetcher?: typeof fetch
}

type OpenRunPullRequestOptions = Options & {
  issueId: string; identifier: string; title: string; summary: string
  branch: string; commit: string; baseBranch: string | null
  allowCreate?: boolean
  existingOnly?: boolean
  draft?: boolean
  titlePrefix?: string
  autoMerge?: boolean
  verificationStatus?: 'passed' | 'failed' | 'not_run'
  /** Host-generated links to captures whose producer explicitly checked them for public sharing. */
  visualEvidence?: PublicationEvidence
  /** The host holds current task/approval authority for each bounded write. */
  withWrite?: <T>(write: () => Promise<T>) => Promise<T>
  /** Bookkeeping once the repository is read with the owner's token; it must not throw. */
  onVerified?: (binding: GitHubRepositoryBinding) => Promise<void>
}

const id = z.number().int().positive().refine(Number.isSafeInteger)
const repoName = /^[a-z0-9_.-]+$/i
const repositorySchema = z.object({ id, full_name: z.string(), default_branch: z.string().min(1) })
const userSchema = z.object({ id, login: z.string().regex(/^[a-z0-9-]+$/i) })
const prSchema = z.object({
  number: id, html_url: z.string(), state: z.enum(['open', 'closed']), draft: z.boolean(),
  title: z.string().max(256).optional(),
  node_id: z.string().min(1).optional(),
  merged_at: z.string().nullable(), body: z.string().nullable(),
  // A single PR carries its line counts; GitHub's list of PRs leaves them out.
  additions: z.number().int().nonnegative().optional(), deletions: z.number().int().nonnegative().optional(),
  changed_files: z.number().int().nonnegative().optional(),
  head: z.object({ ref: z.string(), sha: z.string().regex(/^[a-f0-9]{40,64}$/i).optional(), repo: z.object({ id }).nullable() }),
  base: z.object({ repo: z.object({ id }) }),
  // Who opened it and when, for the PR directory's author column and Since filter.
  user: z.object({ login: z.string().max(100) }).nullable().optional(),
  created_at: z.iso.datetime({ offset: true }).optional(),
})
type PullRequestRecord = z.infer<typeof prSchema>

export function githubRepository(key: string) {
  const [version, host, owner, repo, extra] = key.split('/')
  if (version !== 'v2' || host !== 'github.com' || !owner || !repo || extra !== undefined || !repoName.test(owner) || !repoName.test(repo) || [owner, repo].some(value => value === '.' || value === '..')) {
    throw new PublicationError('repository_not_github')
  }
  try {
    if (normalizeRepository(`https://${host}/${owner}/${repo}.git`).key !== key) throw new Error('Noncanonical key')
  } catch (error) { throw Object.assign(new PublicationError('repository_not_github'), { cause: error }) }
  return { owner, repo, path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new PublicationError('github_request_failed')
  return parsed.data
}

/** The URL and redirects are fixed; no caller can send the person's credential to a git URL. */
function api(fetcher: typeof fetch) {
  return async (path: string, token: string, init: { method?: 'GET' | 'POST' | 'PATCH'; body?: unknown; missing?: PublicationErrorCode } = {}) => {
    let response: Response
    try {
      response = await fetcher(`https://api.github.com${path}`, {
        method: init.method ?? 'GET', redirect: 'error', cache: 'no-store',
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(8_000),
      })
    } catch (error) { throw Object.assign(new PublicationError('github_unavailable', true), { cause: error }) }
    if (response.status === 429 || response.status >= 500 || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) {
      // GitHub's status, for server logs: 429 and a limited 403 are rate limits, 5xx is GitHub itself.
      const now = Date.now()
      const retryAfter = response.headers.get('retry-after')
      const after = retryAfter && (/^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter))
      const reset = response.headers.get('x-ratelimit-remaining') === '0' ? Number(response.headers.get('x-ratelimit-reset')) * 1000 : 0
      const retryAt = Math.max(typeof after === 'number' && Number.isFinite(after) ? after : 0, Number.isFinite(reset) ? reset : 0)
      throw new PublicationError('github_unavailable', true, response.status, retryAt > now ? retryAt : undefined)
    }
    if (response.status === 404 && init.missing) throw new PublicationError(init.missing, init.missing === 'branch_not_pushed', 404)
    // GitHub rejected the person's token: they reconnect GitHub in Mikka.
    if (response.status === 401) throw new PublicationError('github_reconnect_required', false, 401)
    if (response.status === 403 || response.status === 404) throw new PublicationError('github_access_denied', false, response.status)
    if (!response.ok) throw new PublicationError('github_request_failed', false, response.status)
    try { return await response.json() as unknown }
    catch (error) { throw Object.assign(new PublicationError('github_request_failed'), { cause: error }) }
  }
}

/** The token must be the person's own: GitHub's /user is the linked account. */
async function repositoryAccess(options: Options) {
  const repo = githubRepository(options.remoteKey)
  if (!options.token || !(options.installationId ? /^[1-9][0-9]*$/.test(options.installationId) : /^[1-9][0-9]*$/.test(options.githubAccountId ?? ''))) throw new PublicationError('github_identity_required')
  const request = api(options.fetcher ?? fetch)
  const [credentialIdentity, repository] = await Promise.all([
    options.installationId
      ? request('/installation/repositories?per_page=100', options.token).then(value => parse(z.object({ repositories: z.array(repositorySchema) }), value))
      : request('/user', options.token).then(value => parse(userSchema, value)),
    request(repo.path, options.token, { missing: 'github_access_denied' }).then(value => parse(repositorySchema, value)),
  ])
  if ('repositories' in credentialIdentity) {
    if (!credentialIdentity.repositories.some(item => item.id === repository.id && item.full_name.toLowerCase() === repository.full_name.toLowerCase())) throw new PublicationError('github_access_denied')
  } else if (String(credentialIdentity.id) !== options.githubAccountId) throw new PublicationError('github_reconnect_required')
  if (repository.full_name.toLowerCase() !== `${repo.owner}/${repo.repo}`.toLowerCase()) throw new PublicationError('github_access_denied')
  const binding: GitHubRepositoryBinding = { repositoryId: repository.id, githubAccountId: options.githubAccountId ?? null, defaultBranch: repository.default_branch }
  return { ...repo, request, token: options.token, binding }
}

type PublicationContext = {
  options: OpenRunPullRequestOptions
  access: Awaited<ReturnType<typeof repositoryAccess>>
  marker: string
  titlePrefix: string
  visualEvidence: PublicationEvidence | undefined
  write: <T>(operation: () => Promise<T>) => Promise<T>
  assertHeadUnchanged: (latest?: PullRequestRecord, missing?: 'branch_not_pushed') => Promise<void>
  verified: (raw: unknown) => PullRequestRecord
}

function validateOpenOptions(options: OpenRunPullRequestOptions) {
  // Factory's private identifier/title are intentionally unused. Its frozen
  // host branch and issue-bound evidence remain the publication authority.
  const branchIdentifier = options.visualEvidence ? options.branch.slice(options.branch.lastIndexOf('/') + 1) : options.identifier
  if (!validPublicationBranch(options.branch, branchIdentifier) || !/^[a-f0-9]{40,64}$/i.test(options.commit) || !z.uuid().safeParse(options.issueId).success) throw new PublicationError('publication_mismatch')
  const prefix = pullRequestTitlePrefix.safeParse(options.titlePrefix ?? '')
  if (!prefix.success) throw new PublicationError('publication_mismatch')
  if (options.autoMerge && (options.draft || options.verificationStatus !== 'passed')) throw new PublicationError('publication_mismatch')
  if (options.autoMerge && options.installationId) throw new PublicationError('github_identity_required')
  const visualEvidence = options.visualEvidence === undefined ? undefined : validPublicationEvidence(options.visualEvidence)
  if (options.visualEvidence !== undefined && (!visualEvidence || visualEvidence.issueId !== options.issueId || visualEvidence.sha !== options.commit)) throw new PublicationError('factory_public_evidence_required')
  return { titlePrefix: maskCredentials(prefix.data), visualEvidence: visualEvidence ?? undefined }
}

async function syncVisualEvidenceBody(pr: PullRequestRecord, ctx: PublicationContext): Promise<{ pr: PullRequestRecord; evidenceDigest: string | undefined }> {
  const { options, access, marker, visualEvidence, write, assertHeadUnchanged } = ctx
  if (!visualEvidence) return { pr, evidenceDigest: undefined }
  const expectedBody = bodyWithPublicationEvidence(pr.body!, options.issueId, visualEvidence)
  if (!expectedBody) throw new PublicationError('pull_request_conflict')
  let current = pr
  if (current.state === 'open' && !current.merged_at) {
    // Read the current description inside the authority fence, preserving
    // edits made after the PR list was read. Each bounded write rechecks head.
    current = await write(async () => {
      const latest = parse(prSchema, await access.request(`${access.path}/pulls/${current.number}`, access.token))
      if (latest.number !== current.number || latest.html_url !== current.html_url) throw new PublicationError('github_request_failed')
      if (latest.head.ref !== options.branch || latest.head.repo?.id !== access.binding.repositoryId
        || latest.base.repo.id !== access.binding.repositoryId || !latest.body?.trimEnd().endsWith(marker)
        || latest.state !== 'open' || latest.merged_at) throw new PublicationError('pull_request_conflict')
      await assertHeadUnchanged(latest)
      const body = bodyWithPublicationEvidence(latest.body, options.issueId, visualEvidence)
      if (!body) throw new PublicationError('pull_request_conflict')
      if (body === latest.body) return latest
      const saved = parse(prSchema, await access.request(`${access.path}/pulls/${current.number}`, access.token, { method: 'PATCH', body: { body } }))
      if (saved.number !== latest.number || saved.html_url !== latest.html_url || saved.body !== body
        || saved.head.ref !== options.branch || saved.head.repo?.id !== access.binding.repositoryId || saved.base.repo.id !== access.binding.repositoryId) throw new PublicationError('github_request_failed')
      if (saved.head.sha?.toLowerCase() !== options.commit.toLowerCase()) throw new PublicationError('branch_changed')
      return saved
    })
  }
  if (current.body !== bodyWithPublicationEvidence(current.body!, options.issueId, visualEvidence)) throw new PublicationError('factory_public_evidence_required')
  return { pr: current, evidenceDigest: visualEvidence.digest }
}

async function syncTitlePrefix(pr: PullRequestRecord, ctx: PublicationContext): Promise<PullRequestRecord> {
  const { options, access, titlePrefix, write, assertHeadUnchanged, verified } = ctx
  // The native agent may already have opened this task's PR. Apply a saved
  // prefix on that path too, without replacing its public title with private
  // task prose. Replays never prepend the same prefix twice.
  const prefixedTitle = (title: string) => title === titlePrefix || title.startsWith(titlePrefix + ' ')
    ? title : `${titlePrefix} ${title}`.slice(0, 256)
  if (!titlePrefix || pr.state !== 'open' || pr.merged_at || (pr.title && prefixedTitle(pr.title) === pr.title)) return pr
  return write(async () => {
    const latest = verified(await access.request(`${access.path}/pulls/${pr.number}`, access.token))
    if (latest.number !== pr.number || latest.node_id !== pr.node_id || latest.state !== 'open' || latest.merged_at) throw new PublicationError('pull_request_conflict')
    if (!latest.title?.trim()) throw new PublicationError('github_request_failed')
    await assertHeadUnchanged(latest)
    const title = prefixedTitle(latest.title)
    if (title === latest.title) return latest
    const saved = verified(await access.request(`${access.path}/pulls/${pr.number}`, access.token, { method: 'PATCH', body: { title } }))
    if (saved.number !== latest.number || saved.node_id !== latest.node_id || saved.title !== title || saved.state !== 'open' || saved.merged_at) throw new PublicationError('github_request_failed')
    if (saved.head.sha?.toLowerCase() !== options.commit.toLowerCase()) throw new PublicationError('branch_changed')
    return saved
  })
}

async function finalizePullRequest(initialPr: PullRequestRecord, ctx: PublicationContext, readChecks = true): Promise<PublishedPullRequest> {
  const { options, access, write, assertHeadUnchanged, verified } = ctx
  const { pr: withEvidence, evidenceDigest } = await syncVisualEvidenceBody(initialPr, ctx)
  const pr = await syncTitlePrefix(withEvidence, ctx)
  const lines = pr.additions !== undefined && pr.deletions !== undefined ? { additions: pr.additions, deletions: pr.deletions } : {}
  const review: Partial<PublishedPullRequest> = { ...(pr.head.sha ? { branch: pr.head.ref, headSha: pr.head.sha.toLowerCase(),
    ...(pr.changed_files === undefined ? {} : { changedFiles: pr.changed_files }) } : {}),
    ...(pr.user?.login ? { author: pr.user.login } : {}), ...(pr.created_at ? { createdAt: new Date(pr.created_at).toISOString() } : {}) }
  if (!readChecks) review.reviewChecks = null
  else if (pr.head.sha) {
    try { review.reviewChecks = await readReviewChecks(p => access.request(p, access.token), access.path, pr.head.sha) }
    catch (error) {
      // Optional review metadata cannot turn a successfully opened PR into a
      // publication failure. Unknown remains explicit; no green is invented.
      if (!(error instanceof PublicationError)) throw error
      review.reviewChecks = null
    }
  }
  // A later unverified run must not leave an earlier ready-for-review PR open.
  // Only a task-marked PR may be converted; never reopen a closed/merged PR.
  if (options.draft && pr.state === 'open' && !pr.draft && !pr.merged_at) {
    if (!pr.node_id) throw new PublicationError('github_request_failed')
    const converted = parse(z.object({ data: z.object({ convertPullRequestToDraft: z.object({ pullRequest: z.object({ id: z.string(), isDraft: z.literal(true) }) }) }) }), await write(() => access.request('/graphql', access.token, {
      method: 'POST', body: {
        query: 'mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { pullRequest { id isDraft } } }',
        variables: { id: pr.node_id },
      },
    })))
    if (converted.data.convertPullRequestToDraft.pullRequest.id !== pr.node_id) throw new PublicationError('github_request_failed')
    return { url: pr.html_url, ...(pr.title ? { title: pr.title } : {}), state: 'draft', ...lines, ...review, ...(evidenceDigest ? { evidenceDigest } : {}) }
  }
  let autoMergeEnabled = false, autoMergeError: PublicationErrorCode | undefined, autoMergeRetryable = false, autoMergeRetryAt: number | undefined
  if (options.autoMerge && !pr.draft && pr.state === 'open' && !pr.merged_at) {
    if (!pr.node_id) throw new PublicationError('github_request_failed')
    const nodeId = pr.node_id
    await write(async () => {
      const latest = verified(await access.request(`${access.path}/pulls/${pr.number}`, access.token))
      if (latest.node_id !== nodeId || latest.state !== 'open' || latest.draft || latest.merged_at) throw new PublicationError('pull_request_conflict')
      await assertHeadUnchanged(latest)
      try {
        const enabled = parse(z.object({ data: z.object({ enablePullRequestAutoMerge: z.object({ pullRequest: z.object({ id: z.string(), autoMergeRequest: z.object({ enabledAt: z.string() }) }) }) }) }),
          await access.request('/graphql', access.token, { method: 'POST', body: {
            query: 'mutation($id: ID!, $head: GitObjectID!) { enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $head, mergeMethod: MERGE}) { pullRequest { id autoMergeRequest { enabledAt } } } }',
            variables: { id: nodeId, head: options.commit },
          } }))
        if (enabled.data.enablePullRequestAutoMerge.pullRequest.id !== nodeId) throw new PublicationError('github_request_failed')
        autoMergeEnabled = true
      } catch (error) {
        if (!(error instanceof PublicationError)) throw error
        autoMergeError = error.code; autoMergeRetryable = error.retryable; autoMergeRetryAt = error.retryAt
      }
    })
  }
  return { url: pr.html_url, ...(pr.title ? { title: pr.title } : {}), state: pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : pr.draft ? 'draft' : 'open', ...lines, ...review, ...(evidenceDigest ? { evidenceDigest } : {}), ...(autoMergeEnabled ? { autoMergeEnabled } : {}), ...(autoMergeError ? { autoMergeError } : {}), ...(autoMergeRetryable ? { autoMergeRetryable: true } : {}), ...(autoMergeRetryAt ? { autoMergeRetryAt } : {}) }
}

function buildCreatePullRequestBody(options: OpenRunPullRequestOptions, marker: string, visualEvidence: PublicationEvidence | undefined): string {
  const prose = visualEvidence ? factoryPullRequestText(options.issueId)
    : { key: options.identifier, title: maskCredentials(options.title), summary: maskCredentials(options.summary) }
  const draftNote = !options.draft ? '' : options.verificationStatus === 'passed' ? '\n\nOpened as a draft by the pull request defaults.'
    : options.verificationStatus === 'failed' ? '\n\nVerification failed. This draft needs human review.'
    : '\n\nVerification was not run: no repository verification command is configured. This draft needs human review.'
  const body = `${pullRequestBody(undefined, prose)}${draftNote}\n\n${marker}`
  const value = visualEvidence ? bodyWithPublicationEvidence(body, options.issueId, visualEvidence) : body
  if (!value) throw new PublicationError('pull_request_conflict')
  return value
}

/**
 * One PR per task branch (ADR 0024). Replays and ambiguous POST responses
 * first find the issue-marked PR; a human's unrelated PR is never adopted.
 * Every request uses the run owner's own GitHub token (decision 2026-11-02-1600).
 */
export async function openRunPullRequest(options: OpenRunPullRequestOptions): Promise<PublishedPullRequest> {
  const { titlePrefix, visualEvidence } = validateOpenOptions(options)
  const access = await repositoryAccess(options)
  const { request, path, binding } = access
  await options.onVerified?.(binding)
  const writeToken = access.token
  const branchRef = `${path}/git/ref/heads/${options.branch.split('/').map(encodeURIComponent).join('/')}`
  const assertHeadUnchanged = async (latest?: PullRequestRecord, missing?: 'branch_not_pushed') => {
    const expected = options.commit.toLowerCase()
    if (latest && latest.head.sha?.toLowerCase() !== expected) throw new PublicationError('branch_changed')
    const ref = parse(z.object({ object: z.object({ sha: z.string() }) }), await request(branchRef, writeToken, missing ? { missing } : undefined))
    if (ref.object.sha.toLowerCase() !== expected) throw new PublicationError('branch_changed')
  }
  await assertHeadUnchanged(undefined, 'branch_not_pushed')
  const marker = `<!-- mikka-issue:${options.issueId} -->`
  const write = <T>(operation: () => Promise<T>) => options.withWrite ? options.withWrite(operation) : operation()
  const verified = (raw: unknown) => {
    const pr = parse(prSchema, raw)
    if (visualEvidence && pr.head.sha?.toLowerCase() !== options.commit.toLowerCase()) throw new PublicationError('branch_changed')
    if (pr.head.ref !== options.branch || pr.head.repo?.id !== binding.repositoryId || pr.base.repo.id !== binding.repositoryId || !pr.body?.trimEnd().endsWith(marker)) throw new PublicationError('pull_request_conflict')
    if (pr.head.sha && pr.head.sha.toLowerCase() !== options.commit.toLowerCase()) throw new PublicationError('branch_changed')
    const expected = `https://github.com/${access.owner}/${access.repo}/pull/${pr.number}`
    if (pr.html_url.toLowerCase() !== expected.toLowerCase()) throw new PublicationError('github_request_failed')
    return pr
  }
  const ctx: PublicationContext = { options, access, marker, titlePrefix, visualEvidence, write, assertHeadUnchanged, verified }
  const enriched = async (raw: unknown): Promise<PublishedPullRequest> => {
    // The original POST/list is already a complete authority receipt. Never
    // use optional details to rescue a wrong branch, repository or task marker.
    const original = verified(raw)
    let detail: unknown
    try { detail = await request(`${path}/pulls/${original.number}`, writeToken) }
    catch (error) {
      // One bounded enrichment attempt, not another PR creation/recovery loop.
      // Retain known fields from the verified receipt; omitted counts/checks
      // remain unknown. This fallback cannot swallow contradictory JSON below.
      if (!(error instanceof PublicationError)) throw error
      // Visual evidence publication remains mandatory inside finalizePullRequest, including
      // its current authority/head read and acknowledged managed-body write.
      return finalizePullRequest(original, ctx, false)
    }
    const resolved = verified(detail)
    if (resolved.number !== original.number || (original.node_id && resolved.node_id && original.node_id !== resolved.node_id)) throw new PublicationError('pull_request_conflict')
    return finalizePullRequest(resolved, ctx)
  }
  const find = async () => {
    const query = new URLSearchParams({ state: 'all', head: `${access.owner}:${options.branch}`, per_page: '100', sort: 'created', direction: 'desc' })
    const rows = parse(z.array(prSchema), await request(`${path}/pulls?${query}`, writeToken))
    const matching = rows.filter(pr => pr.head.ref === options.branch && pr.head.repo?.id === binding.repositoryId)
    if (!matching.length) return null
    const own = matching.find(pr => pr.body?.trimEnd().endsWith(marker))
    if (!own) throw new PublicationError('pull_request_conflict')
    // A list omits additions/deletions/changed_files. Resolve that one already
    // bound PR during ingestion, never from the inbox/flow read route.
    return enriched(own)
  }
  const existing = await find()
  if (existing) return existing
  if (options.existingOnly) throw new PublicationError('pull_request_missing')
  if (options.allowCreate === false) throw new PublicationError('pull_request_limit')
  let created: PullRequestRecord
  try {
    created = parse(prSchema, await write(async () => {
      if (visualEvidence) await assertHeadUnchanged()
      return request(`${path}/pulls`, writeToken, { method: 'POST', body: {
        title: `${titlePrefix ? `${titlePrefix} ` : ''}${visualEvidence ? factoryPullRequestText(options.issueId).title : `${options.identifier}: ${maskCredentials(options.title)}`}`.slice(0, 256),
        head: options.branch, base: options.baseBranch ?? binding.defaultBranch,
        ...(options.draft ? { draft: true } : {}),
        body: buildCreatePullRequestBody(options, marker, visualEvidence),
      } })
    }))
  } catch (error) {
    // A timeout or 422 may mean GitHub accepted another concurrent attempt.
    const found = await find()
    if (found) return found
    throw error
  }
  // A successful POST's conflicts, draft mutation and optional enrichment are
  // not ambiguous POST outcomes and must never be retried through find().
  return enriched(created)
}

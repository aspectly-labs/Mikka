import 'server-only'
import { CloudServiceError, cloudErrorStatus } from '@/lib/cloud-services/errors'
import { auth } from '@/lib/auth'
import { githubConnectionToken } from './connection'
import { readGitHubAppConfig } from './app-config'

export { GitHubAccessError } from './user-access-error'
import { GitHubAccessError } from './user-access-error'
import { noteGitHubRequest } from '@/lib/dispatch-timing'
import { remainingRequestBudget, type RequestBudget } from '../request-budget'
import { githubRepository } from './run-pull-request'
import { githubGet, githubJsonObject, githubNumericId, githubRequest, type GitHubJsonObject } from './http-json'
import {
  readPullRequestFileContentsWithCredential,
  readPullRequestFilesWithCredential,
  type PullRequestFileContents,
  type PullRequestFiles,
} from './pull-files'
import { syncUserRepositoryInstallations } from './repository-installation-sync'

export { githubGet, type PullRequestFileContents, type PullRequestFiles }

export type AuthorizedGitHubRepository = { id: string; installationId: string; fullName: string; htmlUrl: string; private: boolean; description?: string | null; homepage?: string | null; pushedAt?: string | null }
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/

/** The Plugins → GitHub connection first; a GitHub sign-in account linked before connections existed still works.
 * Without request headers (the Coordinator acts for a user id), the legacy account is read server-side for that user only. */
async function userToken(userId: string, headers?: Headers, minValidityMs?: number, budget?: RequestBudget): Promise<{ token: string; githubAccountId: string; expiresAt: Date | null }> {
  if (budget) remainingRequestBudget(budget)
  let connected: Awaited<ReturnType<typeof githubConnectionToken>>
  try { connected = await githubConnectionToken(userId, { ...(minValidityMs === undefined ? {} : { minValidityMs }), ...(budget ? { budget } : {}) }) }
  catch (error) {
    if (error instanceof DOMException || (error && typeof error === 'object' && 'code' in error && ['55P03', '57014'].includes(String(error.code))))
      // error-cause: connection failures can include encrypted credentials or token refresh parameters.
      throw new GitHubAccessError('githubUnavailable', 502)
    // error-cause: connection decryption/refresh failures can quote token material.
    throw new GitHubAccessError('githubReconnectRequired', 401)
  }
  if (budget) remainingRequestBudget(budget)
  if (connected) return connected
  const accounts: { id: string; userId: string; providerId: string; accountId: string }[] = headers
    ? await auth.api.listUserAccounts({ headers })
    : await (await auth.$context).internalAdapter.findAccounts(userId)
  const account = accounts.find(row => row.providerId === 'github' && row.userId === userId)
  if (!account && headers && accounts.some(row => row.userId !== userId)) throw new GitHubAccessError('authRequired', 401)
  if (!account) throw new GitHubAccessError('githubNotConnected', 409)
  // The legacy library may rotate here. Reserve its full independent 10s
  // HTTP window and persistence, and never race/abandon an in-flight refresh.
  if (budget) remainingRequestBudget(budget, 12_000)
  try {
    // Better Auth takes the internal account row id and decrypts its token. With no
    // headers it looks the account up under body.userId, which only the host sets.
    const access = await auth.api.getAccessToken(headers ? { headers, body: { accountId: account.id } } : { body: { accountId: account.id, userId } })
    if (budget) remainingRequestBudget(budget)
    if (!access.accessToken) throw new Error('missingToken')
    return { token: access.accessToken, githubAccountId: account.accountId, expiresAt: access.accessTokenExpiresAt ? new Date(access.accessTokenExpiresAt) : null }
  } catch (error) {
    // error-cause: the auth library's transport failure may retain OAuth request credentials.
    if (error instanceof DOMException) throw new GitHubAccessError('githubUnavailable', 502)
    // error-cause: the auth library's provider failure can include an OAuth response body.
    if (error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode >= 500) throw new GitHubAccessError('githubUnavailable', 502)
    // error-cause: auth/decryption failures can quote the access or refresh token.
    throw new GitHubAccessError('githubReconnectRequired', 401)
  }
}

/**
 * The person's own GitHub user token for server code acting for a user id with
 * no browser request: their runs, the Coordinator. Checked against their
 * linked GitHub id. It never reaches chat, logs, memory or an error message.
 */
export async function githubTokenForUser(userId: string, options: { minValidityMs?: number; budget?: RequestBudget } = {}): Promise<{ token: string; githubAccountId: string; expiresAt: Date | null }> {
  const credential = await userToken(userId, undefined, options.minValidityMs, options.budget)
  if (githubNumericId((await githubGet(credential.token, '/user', options.budget)).data.id) !== credential.githubAccountId) throw new GitHubAccessError('githubReconnectRequired', 401)
  return credential
}

/** The signed-in person's own GitHub user token, checked against their GitHub id. Never an app or installation token. */
export async function githubUserToken(headers: Headers) {
  const session = await auth.api.getSession({ headers })
  if (!session?.user) throw new GitHubAccessError('authRequired', 401)
  const { token, githubAccountId } = await userToken(session.user.id, headers)
  if (githubNumericId((await githubGet(token, '/user')).data.id) !== githubAccountId) throw new GitHubAccessError('githubReconnectRequired', 401)
  return { userId: session.user.id, githubAccountId, token }
}

async function authorizedRepositories(headers: Headers) {
  const session = await auth.api.getSession({ headers })
  if (!session?.user) throw new GitHubAccessError('authRequired', 401)
  const { login: _login, installationAccounts: _accounts, ...result } = await repositoriesForUser(session.user.id, headers)
  return { userId: session.user.id, ...result }
}

/** What this one user's own GitHub token reaches through the Mikka App: the live source the Plugins page shows. */
async function repositoriesForUser(
  userId: string,
  headers?: Headers,
  options: { budget?: RequestBudget; localAppOnly?: boolean; syncInstallations?: boolean } = {},
) {
  const cloud = options.localAppOnly ? null : await (await import('./cloud')).cloudGitHubRepositories(userId)
  if (cloud) return cloud
  const appId = (await readGitHubAppConfig()).id
  if (!appId || !/^[1-9]\d*$/.test(appId)) throw new GitHubAccessError('githubNotConfigured', 503)
  const { token, githubAccountId } = await userToken(userId, headers, undefined, options.budget)
  let requests = 0
  const get = (path: string) => {
    // One aggregate cap, not a 100-by-100 nested installation/repository cap.
    if (++requests > 100) throw new GitHubAccessError('githubUnavailable', 502)
    return githubGet(token, path, options.budget)
  }
  // Both reads use the one fresh token. Settle both before validating identity
  // first: an identity refusal may already have sent the read-only first page.
  const [identityRead, firstPage] = await Promise.allSettled([
    get('/user'), get('/user/installations?per_page=100&page=1'),
  ])
  if (identityRead.status === 'rejected') throw identityRead.reason
  const identity = identityRead.value.data
  if (githubNumericId(identity.id) !== githubAccountId) throw new GitHubAccessError('githubReconnectRequired', 401)
  if (firstPage.status === 'rejected') throw firstPage.reason
  const login = typeof identity.login === 'string' && identity.login ? identity.login : null
  const installationAccounts: string[] = []
  const installations: string[] = []
  const repositories: AuthorizedGitHubRepository[] = []
  for (let page = 1; ; page++) {
    const result = page === 1 ? firstPage.value : await get(`/user/installations?per_page=100&page=${page}`)
    if (!Array.isArray(result.data.installations)) throw new GitHubAccessError('githubUnavailable', 502)
    for (const value of result.data.installations) {
      const installation = githubJsonObject(value)
      if (githubNumericId(installation.app_id) !== appId || installation.suspended_at != null) continue
      const installationId = githubNumericId(installation.id)
      installations.push(installationId)
      const owner = installation.account && typeof installation.account === 'object' ? (installation.account as GitHubJsonObject).login : null
      if (typeof owner === 'string' && owner) installationAccounts.push(owner)
      for (let repoPage = 1; ; repoPage++) {
        const repos = await get(`/user/installations/${installationId}/repositories?per_page=100&page=${repoPage}`)
        if (!Array.isArray(repos.data.repositories)) throw new GitHubAccessError('githubUnavailable', 502)
        for (const value of repos.data.repositories) {
          if (value == null) continue
          const repo = githubJsonObject(value)
          if (typeof repo.full_name !== 'string' || !REPO_NAME.test(repo.full_name) || typeof repo.private !== 'boolean') throw new GitHubAccessError('githubUnavailable', 502)
          // What the repository says it is, so a name shared by several ("Mikka", mikka-web) can be told apart.
          const text = (field: unknown) => typeof field === 'string' && field.trim() ? field.trim().slice(0, 300) : null
          repositories.push({ id: githubNumericId(repo.id), installationId, fullName: repo.full_name, htmlUrl: `https://github.com/${repo.full_name}`, private: repo.private, description: text(repo.description), homepage: text(repo.homepage), pushedAt: typeof repo.pushed_at === 'string' ? repo.pushed_at : null })
        }
        if (!repos.next) break
      }
    }
    if (!result.next) break
  }
  if (options.syncInstallations) {
    await syncUserRepositoryInstallations(userId, githubAccountId, repositories, options.budget)
  }
  return { githubAccountId, login, installationAccounts, installations, repositories, token }
}

/** Server-only, request-scoped read authority for this viewer and one frozen
 * repository. A cloud installation token may read, but is never a human write
 * credential. No cache or second user-token lookup substitutes for this check. */
export async function githubRepositoryReadCredential(userId: string, remoteKey: string, budget?: RequestBudget): Promise<{
  token: string; repository: AuthorizedGitHubRepository; kind: 'user' | 'installation'; githubAccountId: string | null;
}> {
  if (budget) remainingRequestBudget(budget)
  let repo: ReturnType<typeof githubRepository>
  // error-cause: repository parsing errors can include a credential-bearing remote URL.
  try { repo = githubRepository(remoteKey) } catch { throw new GitHubAccessError('githubRepositoryForbidden', 403) }
  const cloud = await import('./cloud')
  const fromCloud = await cloud.useCloudGitHub(userId)
  let token: string, installationId: string, githubAccountId: string | null, expectedId: string | undefined
  if (fromCloud) {
    const credential = await cloud.cloudGitHubCredential(userId, remoteKey, budget)
    if (!credential) throw new GitHubAccessError('githubNotConnected', 409)
    token = credential.token; installationId = credential.installationId; githubAccountId = credential.githubAccountId ?? null
  } else {
    const access = await repositoriesForUser(userId, undefined, { budget, localAppOnly: true })
    const selected = access.repositories.find(item => item.fullName.toLowerCase() === `${repo.owner}/${repo.repo}`)
    if (!selected || !access.token) throw new GitHubAccessError('githubRepositoryForbidden', 403)
    token = access.token; installationId = selected.installationId; githubAccountId = access.githubAccountId; expectedId = selected.id
  }
  const current = (await githubGet(token, repo.path, budget)).data
  const id = githubNumericId(current.id)
  if (typeof current.full_name !== 'string' || current.full_name.toLowerCase() !== `${repo.owner}/${repo.repo}`
    || typeof current.private !== 'boolean' || (expectedId !== undefined && expectedId !== id)) throw new GitHubAccessError('githubRepositoryForbidden', 403)
  return { token, repository: { id, installationId, fullName: current.full_name, htmlUrl: `https://github.com/${current.full_name}`, private: current.private },
    kind: fromCloud ? 'installation' : 'user', githubAccountId }
}

/** Read one branch page by the repository's verified immutable GitHub ID.
 * Keep branch names and exact commit IDs; GitHub response URLs and tokens stay private. */
export async function readRepositoryBranches(userId: string, fullName: string, page: number, budget: RequestBudget) {
  const { repository, token } = await githubRepositoryReadCredential(userId, 'v2/github.com/' + fullName.toLowerCase(), budget)
  const started = Date.now()
  try {
    const { data, next } = await githubRequest(token, `/repositories/${repository.id}/branches?per_page=100&page=${page}`, budget)
    if (!Array.isArray(data) || data.length > 100) throw new GitHubAccessError('githubUnavailable', 502)
    const branches = data.map(value => {
      const row = githubJsonObject(value), { sha } = githubJsonObject(row.commit)
      if (typeof row.name !== 'string' || !row.name.length || row.name.length > 1024
        || typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new GitHubAccessError('githubUnavailable', 502)
      return { name: row.name, sha }
    })
    return { repository: repository.fullName, branches, nextPage: next ? page + 1 : null }
  } finally { noteGitHubRequest(Date.now() - started) }
}

// A PR author is its user.login. Reviewers, assignees and commit authors are different people.
export async function recentRepositoryPullAuthors(userId: string, remoteKey: string, query: string, budget: RequestBudget) {
  const { token, repository } = await githubRepositoryReadCredential(userId, remoteKey, budget)
  const { data } = await githubRequest(token, `/repositories/${repository.id}/pulls?state=all&sort=updated&direction=desc&per_page=50`, budget)
  if (!Array.isArray(data)) throw new GitHubAccessError('githubUnavailable', 502)
  const names = new Map<string, string>()
  for (const item of data) {
    const login = item?.user?.login
    if (typeof login !== 'string' || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(login)) continue
    if (login.toLowerCase().includes(query.toLowerCase())) names.set(login.toLowerCase(), login)
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b)).slice(0, 20)
}

/** Resolve the selected Git ref inside the admitted repository and return visible metadata only. */
export async function readRepositoryTree(userId: string, fullName: string, ref: string, budget: RequestBudget) {
  const { token, repository } = await githubRepositoryReadCredential(userId, 'v2/github.com/' + fullName.toLowerCase(), budget)
  const path = `/repositories/${repository.id}`
  const { data: commit } = await githubGet(token, `${path}/commits/${encodeURIComponent(ref)}`, budget)
  const treeSha = githubJsonObject(githubJsonObject(commit.commit).tree).sha
  if (typeof commit.sha !== 'string' || !/^[0-9a-f]{40}$/.test(commit.sha)
    || typeof treeSha !== 'string' || !/^[0-9a-f]{40}$/.test(treeSha)) throw new GitHubAccessError('githubUnavailable', 502)
  const { data } = await githubGet(token, `${path}/git/trees/${treeSha}?recursive=1`, budget)
  const { verifiedGitHubTree } = await import('../coding-workspace/diff/github-manifest')
  const { visibleWorkspacePath } = await import('@mikka/protocol/coding-workspace')
  const { sha, nodes } = verifiedGitHubTree(data, treeSha)
  const entries = [...nodes.values()].filter(entry => visibleWorkspacePath(entry.path))
  return { repository: repository.fullName, commitSha: commit.sha, treeSha: sha, entries }
}

const REPO_SNIPPET_MAX_SOURCE_BYTES = 1024 * 1024

type RepositoryFileSnippet =
  | { kind: 'text'; repository: string; content: string; truncated: boolean }
  | { kind: 'unavailable'; reason: 'binary' | 'too_large' | 'not_file' }

function sliceUtf8Bytes(bytes: Buffer, maxBytes: number): { content: string; truncated: boolean } {
  if (bytes.byteLength <= maxBytes) return { content: bytes.toString('utf8'), truncated: false }
  let end = Math.max(0, maxBytes)
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  return { content: bytes.subarray(0, end).toString('utf8'), truncated: true }
}

/** Read a bounded UTF-8 text snippet for one visible file in an admitted repository. */
export async function readRepositoryFileSnippet(
  userId: string,
  fullName: string,
  filePath: string,
  ref: string,
  maxBytes: number,
  budget: RequestBudget,
): Promise<RepositoryFileSnippet> {
  const { visibleWorkspacePath } = await import('@mikka/protocol/coding-workspace')
  if (!filePath || !visibleWorkspacePath(filePath)) throw new GitHubAccessError('githubRepositoryForbidden', 403)
  const { token, repository } = await githubRepositoryReadCredential(userId, 'v2/github.com/' + fullName.toLowerCase(), budget)
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/')
  const started = Date.now()
  let raw: unknown
  try {
    raw = (await githubRequest(token, `/repositories/${repository.id}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`, budget)).data
  } finally {
    noteGitHubRequest(Date.now() - started)
  }
  if (Array.isArray(raw)) return { kind: 'unavailable', reason: 'not_file' }
  const data = githubJsonObject(raw)
  if (data.type !== 'file') return { kind: 'unavailable', reason: 'not_file' }
  if (typeof data.size !== 'number' || data.size > REPO_SNIPPET_MAX_SOURCE_BYTES || data.encoding !== 'base64' || typeof data.content !== 'string') {
    return { kind: 'unavailable', reason: 'too_large' }
  }
  const bytes = Buffer.from(data.content.replace(/\s+/g, ''), 'base64')
  if (bytes.byteLength > REPO_SNIPPET_MAX_SOURCE_BYTES) return { kind: 'unavailable', reason: 'too_large' }
  if (bytes.includes(0)) return { kind: 'unavailable', reason: 'binary' }
  const { content, truncated } = sliceUtf8Bytes(bytes, maxBytes)
  return { kind: 'text', repository: repository.fullName, content, truncated }
}

/**
 * A pull request's changed files, read as the diff the review page draws (`lib/thread-changes.ts`).
 * Same admitted repository as the PR directory: the number is resolved inside the repository's
 * verified immutable ID, so a call can never name another repository's pull request, and never
 * takes a URL. Nothing provider-specific leaves here: no token, no response body.
 */
export async function readPullRequestFiles(
  userId: string,
  fullName: string,
  number: number,
  budget: RequestBudget,
  options?: { includePatch?: boolean },
): Promise<PullRequestFiles> {
  const credential = await githubRepositoryReadCredential(userId, 'v2/github.com/' + fullName.toLowerCase(), budget)
  return readPullRequestFilesWithCredential(credential, number, budget, options)
}

/**
 * Base and head text contents of one changed file in an admitted repository, for
 * expanding unmodified context lines in the PR diff viewer. Scoped to the repository's
 * immutable ID and restricted to visible workspace paths.
 */
export async function readPullRequestFileContents(
  userId: string,
  fullName: string,
  input: { baseSha: string; headSha: string; path: string; oldPath?: string },
  budget: RequestBudget,
): Promise<PullRequestFileContents> {
  return readPullRequestFileContentsWithCredential(
    () => githubRepositoryReadCredential(userId, 'v2/github.com/' + fullName.toLowerCase(), budget),
    input,
    budget,
  )
}

/** For server code acting for a user id with no browser request (the Coordinator). Never returns the token. */
export async function listRepositoriesForUser(userId: string, options?: { budget?: RequestBudget }) {
  const { token: _token, ...result } = await repositoriesForUser(userId, undefined, { ...options, syncInstallations: true })
  return result
}

/** Live GitHub user/App repository intersection; no access is inferred from installation redirect parameters. */
export async function listAuthorizedRepositories(viewerId: string, headers: Headers) {
  const { githubAccountId, installations, repositories } = await repositoriesForUser(viewerId, headers, { syncInstallations: true })
  return { githubAccountId, installations, repositories }
}

export async function readAuthorizedPullRequest(headers: Headers, url: string) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/.exec(url)
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new GitHubAccessError('githubPullRequestInvalid', 400)
  const number = Number(match[2])
  const access = await authorizedRepositories(headers)
  const repo = access.repositories.find(item => item.fullName.toLowerCase() === match[1].toLowerCase())
  if (!repo) throw new GitHubAccessError('githubRepositoryForbidden', 403)
  const token = access.token ?? (await (await import('./cloud')).cloudGitHubCredential(access.userId, `v2/github.com/${repo.fullName.toLowerCase()}`))?.token
  if (!token) throw new GitHubAccessError('githubNotConnected', 409)
  const pr = (await githubGet(token, `/repos/${repo.fullName}/pulls/${number}`)).data
  const baseRepo = githubJsonObject(githubJsonObject(pr.base).repo)
  if (pr.number !== number || githubNumericId(baseRepo.id) !== repo.id || (pr.state !== 'open' && pr.state !== 'closed') || typeof pr.updated_at !== 'string' || !Number.isFinite(Date.parse(pr.updated_at))) throw new GitHubAccessError('githubUnavailable', 502)
  const state: 'open' | 'closed' | 'merged' = pr.state === 'closed' && (pr.merged === true || typeof pr.merged_at === 'string') ? 'merged' : pr.state
  // These timestamps are the provider's event times, not the PR's mutable updated_at.
  // Keep them nullable so consumers can omit an event whose source time is unavailable.
  const eventTime = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
  const title = typeof pr.title === 'string' && pr.title.length <= 256 ? pr.title : null
  return { userId: access.userId, githubAccountId: access.githubAccountId, repoId: repo.id, installationId: repo.installationId, number, url: `https://github.com/${repo.fullName}/pull/${number}`, state, updatedAt: pr.updated_at, title, createdAt: eventTime(pr.created_at), mergedAt: eventTime(pr.merged_at) }
}

export async function authorizedPullWake(userId: string, repo: string, repositoryId: number, installationId: number,
  conflict?: { number: number; head: string }) {
  const budget = { deadline: Date.now() + 25_000 }
  try {
    const credential = await githubRepositoryReadCredential(userId, `v2/github.com/${repo}`, budget)
    if (credential.repository.id !== String(repositoryId) || credential.repository.installationId !== String(installationId)) return false
    if (!conflict) return true
    const { number, head } = conflict
    const { data } = await githubGet(credential.token, `/repositories/${repositoryId}/pulls/${number}`, budget)
    if (data.state !== 'open' || data.number !== number || githubJsonObject(data.head).sha !== head) return false
    return data.mergeable === null ? null : data.mergeable === false
  } catch (error) {
    if (error instanceof GitHubAccessError && error.status < 500 || error instanceof CloudServiceError && [401, 403].includes(cloudErrorStatus(error.code))) return false
    throw error
  }
}

/** Count only configured repositories visible to the reader through both GitHub and the App.
 * A missing grant or incomplete search means the workspace denominator is unknown. */
export async function countWorkspaceMergedPulls(userId: string, repositoryKeys: string[], from: Date, to: Date, previousFrom: Date) {
  if (!repositoryKeys.length) return { current: 0, previous: 0 }
  const unknown = { current: null, previous: null }
  // Legacy OAuth accounts reserve up to 12 seconds for rotating credentials.
  const budget = { deadline: Date.now() + 25_000 }
  try {
    const access = await repositoriesForUser(userId, undefined, { budget })
    let current = 0, previous = 0
    for (const key of new Set(repositoryKeys)) {
      const repo = access.repositories.find(row => 'v2/github.com/' + row.fullName.toLowerCase() === key)
      if (!repo || !REPO_NAME.test(repo.fullName)) return unknown
      const token = access.token ?? (await (await import('./cloud')).cloudGitHubCredential(userId, key, budget))?.token
      if (!token) return unknown
      const count = async (start: Date, end: Date) => {
        const day = (date: Date) => date.toISOString().slice(0, 10)
        const query = `repo:${repo.fullName} is:pr is:merged merged:${day(start)}..${day(new Date(end.getTime() - 1))}`
        const { data } = await githubGet(token, '/search/issues?' + new URLSearchParams({ q: query, per_page: '1' }), budget)
        if (data.incomplete_results !== false || typeof data.total_count !== 'number' || !Number.isSafeInteger(data.total_count) || data.total_count < 0)
          throw new GitHubAccessError('githubUnavailable', 502)
        return data.total_count
      }
      const counts = await Promise.all([count(from, to), count(previousFrom, from)])
      current += counts[0]
      previous += counts[1]
    }
    return { current, previous }
  } catch (error) {
    if (error instanceof GitHubAccessError || error instanceof CloudServiceError || error instanceof DOMException && error.name === 'TimeoutError') return unknown
    throw error
  }
}

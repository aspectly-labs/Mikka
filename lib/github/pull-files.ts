import 'server-only'
import { pullRequestDiffText, pullRequestUnifiedPatch, type PullFileEntry } from '../pull-request-diff'
import type { RequestBudget } from '../request-budget'
import { parseUnifiedDiff, type ThreadChanges } from '../thread-changes'
import { githubGet, githubJsonObject, githubNumericId, githubRequest } from './http-json'
import { GitHubAccessError } from './user-access-error'

/** GitHub serves a pull request's files a hundred at a time; three pages is what one review read draws. */
const PULL_FILES_PAGES = 3
/** Past this much patch text the rest of the change is left to the per-file read (R12 「按文件加载」). */
const PULL_FILES_MAX_PATCH_BYTES = 512 * 1024
/** A repository-relative path: no leading slash, no backslash (a dotfile like `.github/x` is fine). */
const PULL_FILE_PATH = /^[^/\\][^\\]{0,1023}$/
/** The statuses the files endpoint reports, as the diff's own four. */
const PULL_FILE_STATUS: Record<string, PullFileEntry['status'] | undefined> = {
  added: 'added', copied: 'added', removed: 'deleted', renamed: 'renamed', modified: 'modified', changed: 'modified',
}
/** Max decoded text bytes read from GitHub Contents API for hunk context expansion. */
const PULL_FILE_CONTENTS_MAX_BYTES = 1024 * 1024

/** A path GitHub reported; anything else is a provider fault, not a path to draw. */
function pullFilePathIn(value: unknown): string {
  if (typeof value !== 'string' || !PULL_FILE_PATH.test(value) || value.includes('\u0000')
    || value.split('/').some(part => !part || part === '.' || part === '..')) throw new GitHubAccessError('githubUnavailable', 502)
  return value
}

/** A pull request's changed files as the review page reads them: the reference, where its diff starts and ends, and the diff. */
export interface PullRequestFiles {
  /** The admitted repository, `owner/name`. */
  repository: string
  number: number
  url: string
  title: string
  state: 'open' | 'closed' | 'merged'
  base: { ref: string; sha: string }
  head: { ref: string; sha: string }
  /** The diff, parsed by lib/thread-changes.ts. */
  changes: ThreadChanges
  /** Raw unified diff text when requested via `?format=patch`. */
  patch?: string
  /** GitHub had changed files this read did not reach: the page cap or the patch-byte cap stopped it. */
  moreFiles: boolean
  /** Files GitHub sent no patch for — binary, or a diff it truncated — so they list with no lines. */
  patchUnavailable: number
}

export interface PullRequestFileContents {
  oldFile: { name: string; contents: string } | null
  newFile: { name: string; contents: string }
}

type ReadCredential = {
  token: string
  repository: { id: string; fullName: string }
}

export async function readPullRequestFilesWithCredential(
  credential: ReadCredential,
  number: number,
  budget: RequestBudget,
  options?: { includePatch?: boolean },
): Promise<PullRequestFiles> {
  const { token, repository } = credential
  const path = `/repositories/${repository.id}/pulls/${number}`
  const { data: pr } = await githubGet(token, path, budget)
  const base = githubJsonObject(pr.base), head = githubJsonObject(pr.head)
  const url = `https://github.com/${repository.fullName}/pull/${number}`
  // The provider's own URL has to name this repository and this number, or the read is not the one asked for.
  if (pr.number !== number || githubNumericId(githubJsonObject(base.repo).id) !== repository.id || typeof pr.html_url !== 'string'
    || pr.html_url.toLowerCase() !== url.toLowerCase() || (pr.state !== 'open' && pr.state !== 'closed') || typeof pr.title !== 'string'
    || typeof base.sha !== 'string' || !/^[0-9a-f]{40}$/.test(base.sha) || typeof base.ref !== 'string'
    || typeof head.sha !== 'string' || !/^[0-9a-f]{40}$/.test(head.sha) || typeof head.ref !== 'string') throw new GitHubAccessError('githubUnavailable', 502)
  const files: PullFileEntry[] = []
  let moreFiles = false, patchUnavailable = 0, patchBytes = 0, next = false
  for (let index = 1; index <= PULL_FILES_PAGES; index++) {
    const { data, next: another } = await githubRequest(token, `${path}/files?per_page=100&page=${index}`, budget)
    if (!Array.isArray(data) || data.length > 100) throw new GitHubAccessError('githubUnavailable', 502)
    next = another
    for (const value of data) {
      const file = githubJsonObject(value)
      const status = typeof file.status === 'string' ? PULL_FILE_STATUS[file.status] : undefined
      const previous = file.previous_filename === undefined ? null : pullFilePathIn(file.previous_filename)
      if (!status || (file.patch != null && typeof file.patch !== 'string')) throw new GitHubAccessError('githubUnavailable', 502)
      const patch = typeof file.patch === 'string' ? file.patch : null
      // GitHub leaves the patch out for binary files and for diffs it truncated itself: the file
      // still lists, with no lines, which is exactly what the diff draws for both.
      if (patch) patchBytes += patch.length
      if (!patch) patchUnavailable++
      if (patchBytes > PULL_FILES_MAX_PATCH_BYTES) { moreFiles = true; break }
      files.push({ path: pullFilePathIn(file.filename), previousPath: previous, status, patch })
    }
    if (moreFiles || !next) break
  }
  // A page cap reached with another page waiting is still a change we did not read.
  if (next) moreFiles = true
  const merged = typeof pr.merged_at === 'string' || pr.merged === true
  return {
    repository: repository.fullName, number, url, title: pr.title.slice(0, 1000),
    state: pr.state === 'closed' && merged ? 'merged' : pr.state,
    base: { ref: base.ref, sha: base.sha }, head: { ref: head.ref, sha: head.sha },
    changes: parseUnifiedDiff(pullRequestDiffText(files)),
    ...(options?.includePatch ? { patch: pullRequestUnifiedPatch(files) } : {}),
    moreFiles, patchUnavailable,
  }
}

async function readRepositoryTextFileAtSha(
  token: string,
  repositoryId: string,
  filePath: string,
  sha: string,
  budget: RequestBudget,
): Promise<string> {
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/')
  const { data } = await githubGet(token, `/repositories/${repositoryId}/contents/${encodedPath}?ref=${sha}`, budget)
  if (data.type !== 'file' || data.encoding !== 'base64' || typeof data.content !== 'string'
    || typeof data.size !== 'number' || data.size > PULL_FILE_CONTENTS_MAX_BYTES) {
    throw new GitHubAccessError('githubUnavailable', 502)
  }
  const bytes = Buffer.from(data.content.replace(/\s+/g, ''), 'base64')
  if (bytes.byteLength > PULL_FILE_CONTENTS_MAX_BYTES || bytes.includes(0)) {
    throw new GitHubAccessError('githubUnavailable', 502)
  }
  return bytes.toString('utf8')
}

export async function readPullRequestFileContentsWithCredential(
  resolveCredential: () => Promise<ReadCredential>,
  input: { baseSha: string; headSha: string; path: string; oldPath?: string },
  budget: RequestBudget,
): Promise<PullRequestFileContents> {
  const newPath = pullFilePathIn(input.path)
  const oldPath = input.oldPath ? pullFilePathIn(input.oldPath) : newPath
  const { visibleWorkspacePath } = await import('@mikka/protocol/coding-workspace')
  if (!visibleWorkspacePath(newPath) || !visibleWorkspacePath(oldPath)) {
    throw new GitHubAccessError('githubRepositoryForbidden', 403)
  }
  if (!/^[0-9a-f]{40}$/.test(input.baseSha) || !/^[0-9a-f]{40}$/.test(input.headSha)) {
    throw new GitHubAccessError('githubUnavailable', 502)
  }
  const { token, repository } = await resolveCredential()
  const [oldContents, newContents] = await Promise.all([
    readRepositoryTextFileAtSha(token, repository.id, oldPath, input.baseSha, budget),
    readRepositoryTextFileAtSha(token, repository.id, newPath, input.headSha, budget),
  ])
  return {
    oldFile: { name: oldPath, contents: oldContents },
    newFile: { name: newPath, contents: newContents },
  }
}

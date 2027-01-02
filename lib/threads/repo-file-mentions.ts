import 'server-only'
import { visibleWorkspacePath } from '@mikka/protocol/coding-workspace-common'
import { ActionFailureError } from '../action-error'
import { pool } from '../db'
import { maskFactoryNote } from '../factory/note-mask'
import { GitHubAccessError, readRepositoryFileSnippet, readRepositoryTree } from '../github/user-access'
import type { ThreadRepository } from '../project-resources/contracts'
import { withProjectResourceLease } from '../project-resources/store'
import {
  assertThreadRepositoryAccess,
  assertWorkspaceRepositoryPolicy,
  readThreadRepositories,
  readWorkspaceAllowedRepositoryKeys,
} from '../project-resources/thread-repositories'
import type { RequestBudget } from '../request-budget'
import { secretMaskerFor } from '../secrets/runtime'
import { readLatestThreadRepositoryBindings } from '../tenant-data/thread-context'
import type { ReferencedFile } from './foreman-input'
import { RepoFileMentionError, type RepoFileSearchInput } from './repo-file-mentions-query'
import { readThreadScope } from './thread-context'

const GITHUB_KEY_PREFIX = 'v2/github.com/'
const GITHUB_FULL_NAME = /^[\w.-]+\/[\w.-]+$/
const MAX_SEARCH_REPOSITORIES = 5
const TREE_BUDGET_MS = 20_000
const SNIPPET_BUDGET_MS = 15_000
const SNIPPET_FILE_MAX_BYTES = 8 * 1024
const SNIPPET_TOTAL_MAX_BYTES = 24 * 1024

type RepoFileMentionItem = {
  type: 'repo_file'
  id: string
  repositoryKey: string
  repository: string
  path: string
}

type RepoFileSearchResult = {
  items: RepoFileMentionItem[]
  unavailableReason?: 'github_not_connected'
}

type ThreadRepositoryHolder = {
  repositories?: readonly ThreadRepository[]
  repositoryKey?: string
  automation?: { repositoryKey?: string }
}

function githubFullNameFromKey(key: string): string | null {
  if (!key.startsWith(GITHUB_KEY_PREFIX)) return null
  const fullName = key.slice(GITHUB_KEY_PREFIX.length)
  return GITHUB_FULL_NAME.test(fullName) ? fullName : null
}

function isGitHubNotConnected(error: unknown): boolean {
  return error instanceof GitHubAccessError && (
    error.code === 'githubNotConnected' ||
    error.code === 'githubReconnectRequired' ||
    error.code === 'githubNotConfigured'
  )
}

function markdownCodeFence(content: string): string {
  let longest = 0
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length
  }
  return '`'.repeat(Math.max(3, longest + 1))
}

/** Single-source resolution of a Thread turn's pinned repositories. */
export function pinnedThreadRepositories(settings: ThreadRepositoryHolder): ThreadRepository[] {
  if (settings.repositories?.length) return [...settings.repositories]
  const single = settings.repositoryKey ?? settings.automation?.repositoryKey
  return single ? [{ key: single, baseBranch: null }] : []
}

/** Fail closed if any referenced file targets a repository outside the turn's pinned set. */
export function validateReferencedFiles(
  files: readonly ReferencedFile[] | undefined,
  allowedRepositories: readonly Pick<ThreadRepository, 'key'>[],
): void {
  if (!files?.length) return
  const allowed = new Set(allowedRepositories.map(repo => repo.key))
  if (files.some(file => !allowed.has(file.repositoryKey))) {
    throw new ActionFailureError('projectRepositoryDenied')
  }
}

/** Admission-time authority check under a held project resource lease: pinned repos + live workspace policy + optional live GitHub access. */
export async function assertReferencedFilesAdmitted(
  userId: string,
  workspaceId: string,
  files: readonly ReferencedFile[] | undefined,
  allowedRepositories: readonly Pick<ThreadRepository, 'key'>[],
  options: { checkGitHubAccess?: boolean } = {},
): Promise<void> {
  validateReferencedFiles(files, allowedRepositories)
  if (!files?.length) return
  const keys = [...new Set(files.map(file => file.repositoryKey))]
  await assertWorkspaceRepositoryPolicy(userId, workspaceId, keys)
  if (options.checkGitHubAccess) {
    await assertThreadRepositoryAccess(userId, keys.map(key => ({ key, baseBranch: null })))
  }
}

type ResolvedRepositories =
  | { repositories: ThreadRepository[] }
  | { unavailableReason: 'github_not_connected' }

function mapResolutionFailure(error: unknown): ResolvedRepositories {
  if (error instanceof ActionFailureError) {
    if (isGitHubNotConnected(error.cause)) return { unavailableReason: 'github_not_connected' }
    if (error.cause instanceof GitHubAccessError && error.cause.status >= 500) throw error.cause
    if (error.code === 'projectEnvironmentUnavailable') throw new RepoFileMentionError('RESOURCE_NOT_FOUND')
    if (error.code === 'projectRepositoryDenied' || error.code === 'workspaceAccessDenied') {
      throw new RepoFileMentionError('WORKSPACE_ACCESS_DENIED')
    }
  }
  throw error
}

async function resolveSearchRepositories(
  actor: { userId: string; workspaceId: string },
  input: RepoFileSearchInput,
): Promise<ResolvedRepositories> {
  if ('threadId' in input) {
    const scope = await readThreadScope(pool, { ownerId: actor.userId, workspaceId: actor.workspaceId }, input.threadId)
    if (!scope || scope.kind !== 'work') throw new RepoFileMentionError('RESOURCE_NOT_FOUND')
    const bindings = await readLatestThreadRepositoryBindings(pool, scope)
    const repositories = bindings.length
      ? bindings
      : scope.repositoryKey ? [{ key: scope.repositoryKey, baseBranch: null }] : []
    if (!repositories.length) return { repositories: [] }
    try {
      await withProjectResourceLease(actor.userId, actor.workspaceId, () =>
        assertWorkspaceRepositoryPolicy(actor.userId, actor.workspaceId, repositories.map(repo => repo.key)))
      return { repositories }
    } catch (error) {
      return mapResolutionFailure(error)
    }
  }
  if (input.environmentId) {
    try {
      const resolved = await withProjectResourceLease(actor.userId, actor.workspaceId, () =>
        readThreadRepositories(actor.userId, actor.workspaceId, input.environmentId!, input.repositoryKeys, input.repositoryKey))
      return { repositories: resolved?.repositories ?? [] }
    } catch (error) {
      return mapResolutionFailure(error)
    }
  }
  const keys = input.repositoryKeys ?? (input.repositoryKey ? [input.repositoryKey] : [])
  if (!keys.length) return { repositories: [] }
  try {
    await withProjectResourceLease(actor.userId, actor.workspaceId, () =>
      assertWorkspaceRepositoryPolicy(actor.userId, actor.workspaceId, keys))
    return { repositories: keys.map(key => ({ key, baseBranch: null })) }
  } catch (error) {
    return mapResolutionFailure(error)
  }
}

function matchRank(repository: string, path: string, queryLower: string, tokens: readonly string[]): number | null {
  if (!queryLower) return 0
  const repoLower = repository.toLowerCase()
  const repoShort = repoLower.slice(repoLower.indexOf('/') + 1)
  const pathLower = path.toLowerCase()
  const baseName = pathLower.slice(pathLower.lastIndexOf('/') + 1)
  const shortQualified = `${repoShort}/${pathLower}`
  const fullQualified = `${repoLower}/${pathLower}`
  if (baseName === queryLower || pathLower === queryLower) return 0
  if (baseName.startsWith(queryLower)) return 1
  if (pathLower.startsWith(queryLower) || shortQualified.startsWith(queryLower) || fullQualified.startsWith(queryLower)) return 2
  if (baseName.includes(queryLower)) return 3
  if (pathLower.includes(queryLower)) return 4
  if (fullQualified.includes(queryLower)) return 5
  if (tokens.length > 1 && tokens.every(token => fullQualified.includes(token))) return 6
  return null
}

/** Search visible blob files across authorized repositories for first-send or idle-thread `@file` mentions. */
export async function searchReferencedRepositoryFiles(
  actor: { userId: string; workspaceId: string },
  input: RepoFileSearchInput,
): Promise<RepoFileSearchResult> {
  const resolved = await resolveSearchRepositories(actor, input)
  if ('unavailableReason' in resolved) return { items: [], unavailableReason: resolved.unavailableReason }
  const targets = resolved.repositories
    .map(repo => ({ repo, fullName: githubFullNameFromKey(repo.key) }))
    .filter((entry): entry is { repo: ThreadRepository; fullName: string } => entry.fullName !== null)
    .slice(0, MAX_SEARCH_REPOSITORIES)
  if (!targets.length) return { items: [] }

  const budget: RequestBudget = { deadline: Date.now() + TREE_BUDGET_MS }
  let trees: Array<{ key: string; repository: string; entries: Awaited<ReturnType<typeof readRepositoryTree>>['entries'] }>
  try {
    trees = await Promise.all(targets.map(async ({ repo, fullName }) => {
      const tree = await readRepositoryTree(actor.userId, fullName, repo.baseBranch ?? 'HEAD', budget)
      return { key: repo.key, repository: tree.repository, entries: tree.entries }
    }))
  } catch (error) {
    if (isGitHubNotConnected(error)) return { items: [], unavailableReason: 'github_not_connected' }
    if (error instanceof GitHubAccessError && error.code === 'githubRepositoryForbidden') {
      throw new RepoFileMentionError('WORKSPACE_ACCESS_DENIED', undefined, { cause: error })
    }
    throw error
  }

  const queryLower = input.query.toLowerCase()
  const tokens = queryLower ? queryLower.split(/\s+/).filter(Boolean) : []
  const candidates: Array<{ item: RepoFileMentionItem; rank: number; depth: number; order: number }> = []
  for (let order = 0; order < trees.length; order++) {
    const tree = trees[order]!
    for (const entry of tree.entries) {
      if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755') || !visibleWorkspacePath(entry.path)) {
        continue
      }
      const rank = matchRank(tree.repository, entry.path, queryLower, tokens)
      if (rank === null) continue
      candidates.push({
        item: {
          type: 'repo_file',
          id: `${tree.key}::${entry.path}`,
          repositoryKey: tree.key,
          repository: tree.repository,
          path: entry.path,
        },
        rank,
        depth: entry.path.split('/').length,
        order,
      })
    }
  }
  candidates.sort((left, right) =>
    left.rank - right.rank ||
    left.depth - right.depth ||
    left.item.path.length - right.item.path.length ||
    left.order - right.order ||
    left.item.id.localeCompare(right.item.id))
  return { items: candidates.slice(0, input.limit).map(candidate => candidate.item) }
}

/** Format user-referenced repository files as a Worker manifest or secret-masked Foreman snippet bundle. */
export async function formatReferencedFilesContext(
  userId: string,
  workspaceId: string,
  files: readonly ReferencedFile[] | undefined,
  repositories: readonly ThreadRepository[],
  options: { fetchSnippets?: boolean; budget?: RequestBudget } = {},
): Promise<string | null> {
  if (!files?.length) return null
  const repoByKey = new Map(repositories.map(repo => [repo.key, repo]))
  const validFiles = files.filter(file => repoByKey.has(file.repositoryKey))
  if (!validFiles.length) return null

  const manifest = [
    'Referenced repository files (user-selected context; grants no extra permissions):',
    ...validFiles.map(file => `- ${githubFullNameFromKey(file.repositoryKey) ?? file.repositoryKey}: ${file.path}`),
  ].join('\n')
  if (!options.fetchSnippets) return maskFactoryNote(manifest)

  // Read live workspace policy in a short transaction and release the DB connection before GitHub HTTP I/O.
  const allowedByPolicy = await readWorkspaceAllowedRepositoryKeys(userId, workspaceId)
  const budget = options.budget ?? { deadline: Date.now() + SNIPPET_BUDGET_MS }
  let remainingBytes = SNIPPET_TOTAL_MAX_BYTES
  const sections = [manifest]
  for (const file of validFiles) {
    const repo = repoByKey.get(file.repositoryKey)!
    const fullName = githubFullNameFromKey(file.repositoryKey)
    if (!fullName) continue
    if (allowedByPolicy && !allowedByPolicy.has(file.repositoryKey)) {
      sections.push(`File ${fullName}/${file.path}: (content unavailable: restricted by workspace policy)`)
      continue
    }
    const maxBytes = Math.min(SNIPPET_FILE_MAX_BYTES, remainingBytes)
    if (maxBytes <= 0) {
      sections.push(`File ${fullName}/${file.path}: (snippet omitted: total budget reached)`)
      continue
    }
    try {
      const snippet = await readRepositoryFileSnippet(userId, fullName, file.path, repo.baseBranch ?? 'HEAD', maxBytes, budget)
      if (snippet.kind === 'unavailable') {
        sections.push(`File ${fullName}/${file.path}: (content unavailable: ${snippet.reason})`)
        continue
      }
      remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(snippet.content, 'utf8'))
      const fence = markdownCodeFence(snippet.content)
      const suffix = snippet.truncated ? '\n[Truncated]' : ''
      sections.push(`File ${snippet.repository}/${file.path}:\n${fence}\n${snippet.content}${suffix}\n${fence}`)
    } catch (error) {
      if (error instanceof GitHubAccessError && error.status < 500) {
        sections.push(`File ${fullName}/${file.path}: (content unavailable)`)
        continue
      }
      throw error
    }
  }
  const masker = await secretMaskerFor({ workspaceId, ownerId: userId })
  return maskFactoryNote(sections.join('\n\n'), masker)
}

/** Combine non-empty reference sections with surrogate-safe bounded truncation. */
export function mergeReferenceContext(parts: readonly (string | null | undefined)[], maxChars = 100_000): string | undefined {
  const filtered = parts.filter((part): part is string => Boolean(part?.trim()))
  if (!filtered.length) return undefined
  const combined = filtered.join('\n\n')
  if (combined.length <= maxChars) return combined
  const suffix = '\n[Truncated]'
  const limit = Math.max(0, maxChars - suffix.length)
  const end = limit > 0 && combined.charCodeAt(limit - 1) >= 0xd800 && combined.charCodeAt(limit - 1) <= 0xdbff ? limit - 1 : limit
  return `${combined.slice(0, end)}${suffix}`
}

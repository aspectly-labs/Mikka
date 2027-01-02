import { z } from 'zod'
import { ActionFailureError } from '../action-error'
import { maskFactoryNote } from '../factory/note-mask'
import { projectRepositoryKey, type ThreadRepository } from '../project-resources/contracts'
import type { ReferencedFile } from './foreman-input'

const DEFAULT_LIMIT = 25
const MAX_LIMIT = 50
const UUID_SCHEMA = z.uuid()
const GITHUB_KEY_PREFIX = 'v2/github.com/'
const GITHUB_FULL_NAME = /^[\w.-]+\/[\w.-]+$/

type RepoFileMentionContractCode = 'VALIDATION_ERROR' | 'WORKSPACE_ACCESS_DENIED' | 'RESOURCE_NOT_FOUND'

export class RepoFileMentionError extends Error {
  constructor(readonly contractCode: RepoFileMentionContractCode, readonly param?: string, options?: ErrorOptions) {
    super(contractCode, options)
    this.name = 'RepoFileMentionError'
  }
}

export type RepoFileSearchInput =
  | { threadId: string; query: string; limit: number }
  | { environmentId?: string; repositoryKeys?: string[]; repositoryKey?: string; query: string; limit: number }

type ThreadRepositoryHolder = {
  repositories?: readonly ThreadRepository[]
  repositoryKey?: string
  automation?: { repositoryKey?: string }
}

export function githubFullNameFromKey(key: string): string | null {
  if (!key.startsWith(GITHUB_KEY_PREFIX)) return null
  const fullName = key.slice(GITHUB_KEY_PREFIX.length)
  return GITHUB_FULL_NAME.test(fullName) ? fullName : null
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

/** Pure Worker manifest formatter for user-referenced repository files (no DB/GitHub I/O). */
export function formatReferencedFilesManifest(
  files: readonly ReferencedFile[] | undefined,
  repositories: readonly Pick<ThreadRepository, 'key'>[],
): string | null {
  if (!files?.length) return null
  const allowed = new Set(repositories.map(repo => repo.key))
  const validFiles = files.filter(file => allowed.has(file.repositoryKey))
  if (!validFiles.length) return null
  const manifest = [
    'Referenced repository files (user-selected context; grants no extra permissions):',
    ...validFiles.map(file => `- ${githubFullNameFromKey(file.repositoryKey) ?? file.repositoryKey}: ${file.path}`),
  ].join('\n')
  return maskFactoryNote(manifest)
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

function parseLimit(raw: string | null): number {
  if (raw === null || raw.trim() === '') return DEFAULT_LIMIT
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) throw new RepoFileMentionError('VALIDATION_ERROR', 'limit')
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new RepoFileMentionError('VALIDATION_ERROR', 'limit')
  return Math.min(MAX_LIMIT, parsed)
}

function parseRepositoryKeysParam(raw: string | null): string[] | undefined {
  if (raw === null) return undefined
  const tokens = raw.split(',').map(part => part.trim()).filter(Boolean)
  if (!tokens.length) {
    if (raw.trim() !== '') throw new RepoFileMentionError('VALIDATION_ERROR', 'repositoryKeys')
    return undefined
  }
  if (tokens.length > 100) throw new RepoFileMentionError('VALIDATION_ERROR', 'repositoryKeys')
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    const parsed = projectRepositoryKey.safeParse(token)
    if (!parsed.success) throw new RepoFileMentionError('VALIDATION_ERROR', 'repositoryKeys')
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data)
      deduped.push(parsed.data)
    }
  }
  return deduped
}

/** Pure query boundary parser for `GET /api/mentions?type=repo_file` (fails closed before DB/network I/O). */
export function parseRepoFileMentionQuery(params: URLSearchParams): RepoFileSearchInput {
  const query = (params.get('q') ?? '').trim()
  const limit = parseLimit(params.get('limit'))
  const threadIdRaw = params.get('threadId')?.trim()
  if (threadIdRaw) {
    const parsedThread = UUID_SCHEMA.safeParse(threadIdRaw)
    if (!parsedThread.success) throw new RepoFileMentionError('VALIDATION_ERROR', 'threadId')
    return { threadId: parsedThread.data.toLowerCase(), query, limit }
  }
  const envRaw = params.get('environmentId')?.trim()
  let environmentId: string | undefined
  if (envRaw) {
    const parsedEnv = UUID_SCHEMA.safeParse(envRaw)
    if (!parsedEnv.success) throw new RepoFileMentionError('VALIDATION_ERROR', 'environmentId')
    environmentId = parsedEnv.data.toLowerCase()
  }
  const repositoryKeys = parseRepositoryKeysParam(params.get('repositoryKeys'))
  const repoKeyRaw = params.get('repositoryKey')?.trim()
  let repositoryKey: string | undefined
  if (repoKeyRaw) {
    const parsedKey = projectRepositoryKey.safeParse(repoKeyRaw)
    if (!parsedKey.success) throw new RepoFileMentionError('VALIDATION_ERROR', 'repositoryKey')
    repositoryKey = parsedKey.data
  }
  if (repositoryKeys && repositoryKey && !repositoryKeys.includes(repositoryKey)) {
    throw new RepoFileMentionError('VALIDATION_ERROR', 'repositoryKey')
  }
  return { environmentId, repositoryKeys, repositoryKey, query, limit }
}

import { z } from 'zod'
import { projectRepositoryKey } from '../project-resources/contracts'

const DEFAULT_LIMIT = 25
const MAX_LIMIT = 50
const UUID_SCHEMA = z.uuid()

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

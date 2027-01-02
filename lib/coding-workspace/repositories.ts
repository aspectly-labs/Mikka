import 'server-only'
import { deriveRepositoryScopeId } from '@mikka/protocol/coding-workspace'
import { projectRepositoryKey, type ProjectExecutionSnapshot } from '../project-resources/contracts'

export interface RunRepositoryScope {
  repoId: string
  repositoryKey: string
  name: string
  baseBranch: string | null
  isPrimary: boolean
}

export interface RunRepositorySource {
  deviceRepoId: string | null
  remoteKey: string | null
  baseBranch?: string | null
  execution?: ProjectExecutionSnapshot | null
  threadScoped?: boolean
  startupRepositories?: unknown
  /** Display-only seed when a report-only run has no deviceRepoId. Never pass for live/historical authority. */
  fallbackScopeSeed?: string | null
}

type SiblingEntry = { key: string; baseBranch: string | null }

function repositoryDisplayName(repositoryKey: string): string {
  if (repositoryKey.startsWith('v2/github.com/')) return repositoryKey.slice('v2/github.com/'.length)
  if (repositoryKey.startsWith('v2/')) {
    const parts = repositoryKey.slice(3).split('/')
    if (parts.length >= 3) return parts.slice(1).join('/')
  }
  return repositoryKey
}

/** Single-source repositoryKey canonicalizer used across HTTP and resolver boundaries. */
export function canonicalRepositoryKey(value: string): string {
  const parsed = projectRepositoryKey.safeParse(value)
  return parsed.success ? parsed.data : value
}

function admittedSiblingEntries(
  execution: ProjectExecutionSnapshot | null | undefined,
  rawStartup: unknown,
  threadScopedFlag?: boolean,
): SiblingEntry[] {
  const environment = execution?.environment
  const threadScoped = environment?.threadScoped === true || threadScopedFlag === true
  if (!threadScoped) return []

  const seen = new Set<string>()
  const out: SiblingEntry[] = []
  const branchByKey = new Map<string, string | null>()
  if (environment?.repositories) {
    for (const row of environment.repositories) {
      const parsed = projectRepositoryKey.safeParse(row?.key)
      if (parsed.success) branchByKey.set(parsed.data, row.baseBranch ?? null)
    }
  }
  if (Array.isArray(rawStartup)) {
    for (const item of rawStartup) {
      if (!item || typeof item !== 'object') continue
      const entry = item as { key?: unknown; baseBranch?: unknown }
      const parsed = projectRepositoryKey.safeParse(entry.key)
      if (parsed.success && typeof entry.baseBranch === 'string' && entry.baseBranch.length > 0) {
        branchByKey.set(parsed.data, entry.baseBranch)
      }
    }
  }
  const add = (rawKey: unknown, rawBranch: unknown) => {
    const parsed = projectRepositoryKey.safeParse(rawKey)
    if (!parsed.success || seen.has(parsed.data)) return
    seen.add(parsed.data)
    const baseBranch = typeof rawBranch === 'string' && rawBranch.length > 0
      ? rawBranch
      : branchByKey.get(parsed.data) ?? null
    out.push({ key: parsed.data, baseBranch })
  }
  if (Array.isArray(environment?.repositoryKeys)) {
    for (const key of environment.repositoryKeys) add(key, undefined)
  }
  if (Array.isArray(rawStartup)) {
    for (const item of rawStartup) {
      if (!item || typeof item !== 'object') continue
      const entry = item as { key?: unknown; baseBranch?: unknown }
      add(entry.key, entry.baseBranch)
    }
  }
  return out
}

/** Single-source resolver projecting a Run's primary device_repos row and
 * frozen thread-scoped repositories into one ordered, deduped repositories[].
 * Single-repo runs are strictly repositories.length === 1 (isPrimary: true). */
export function resolveRunRepositories(source: RunRepositorySource): RunRepositoryScope[] {
  const scopeSeed = source.deviceRepoId ?? source.fallbackScopeSeed ?? null
  if (!scopeSeed) return []

  const siblings = admittedSiblingEntries(source.execution, source.startupRepositories, source.threadScoped)
  const branchByKey = new Map(siblings.map(entry => [entry.key, entry.baseBranch]))
  const seen = new Set<string>()
  const out: RunRepositoryScope[] = []

  if (source.remoteKey && !source.remoteKey.startsWith('thread:')) {
    const key = canonicalRepositoryKey(source.remoteKey)
    seen.add(key)
    out.push({
      repoId: source.deviceRepoId ?? deriveRepositoryScopeId(scopeSeed, key),
      repositoryKey: key,
      name: repositoryDisplayName(key),
      baseBranch: source.baseBranch ?? source.execution?.baseBranch ?? branchByKey.get(key) ?? null,
      isPrimary: true,
    })
  } else if (!source.deviceRepoId && source.fallbackScopeSeed && source.execution?.repositoryKey) {
    const parsed = projectRepositoryKey.safeParse(source.execution.repositoryKey)
    if (parsed.success) {
      seen.add(parsed.data)
      out.push({
        repoId: deriveRepositoryScopeId(scopeSeed, parsed.data),
        repositoryKey: parsed.data,
        name: repositoryDisplayName(parsed.data),
        baseBranch: source.execution.baseBranch ?? branchByKey.get(parsed.data) ?? null,
        isPrimary: true,
      })
    }
  }

  for (const entry of siblings) {
    if (seen.has(entry.key)) continue
    seen.add(entry.key)
    out.push({
      repoId: deriveRepositoryScopeId(scopeSeed, entry.key),
      repositoryKey: entry.key,
      name: repositoryDisplayName(entry.key),
      baseBranch: entry.baseBranch,
      isPrimary: false,
    })
  }
  return out
}

export function findRunRepository(
  repositories: readonly RunRepositoryScope[],
  repoId: string,
  repositoryKey?: string,
): RunRepositoryScope | null {
  const match = repositories.find(repo => repo.repoId === repoId)
  if (!match) return null
  if (repositoryKey !== undefined && match.repositoryKey !== canonicalRepositoryKey(repositoryKey)) return null
  return match
}

/** True when (repoId, repositoryKey) is an admitted non-primary thread-scoped
 * repository whose derived UUIDv5 matches the Run's deviceRepoId (when present). */
export function matchesAdmittedSiblingRepository(
  source: Pick<RunRepositorySource, 'deviceRepoId' | 'execution' | 'threadScoped' | 'startupRepositories'>,
  repoId: string,
  repositoryKey: string,
): boolean {
  const canonical = canonicalRepositoryKey(repositoryKey)
  const siblings = admittedSiblingEntries(source.execution, source.startupRepositories, source.threadScoped)
  if (!siblings.some(entry => entry.key === canonical)) return false
  if (source.deviceRepoId) {
    if (repoId === source.deviceRepoId) return false
    return repoId === deriveRepositoryScopeId(source.deviceRepoId, canonical)
  }
  return true
}

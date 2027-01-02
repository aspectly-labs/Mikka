import 'server-only'
import { sql } from 'drizzle-orm'
import { ActionFailureError } from '../action-error'
import { environmentConfiguration, environmentRepositories, type ThreadRepository } from './contracts'
import { environmentRepositoryRows, visibleEnvironment, withProjectResourceLease, type EnvironmentRow } from './environment-persistence'

export async function assertThreadRepositoryAccess(userId: string, repositories: ThreadRepository[]) {
  if (!repositories.length) return
  const { listRepositoriesForUser, GitHubAccessError } = await import('../github/user-access')
  const access = await listRepositoriesForUser(userId).catch(error => {
    if (error instanceof GitHubAccessError) throw new ActionFailureError('projectRepositoryDenied', undefined, undefined, { cause: error })
    throw error
  })
  const allowed = new Set(access.repositories.map(repo => 'v2/github.com/' + repo.fullName.toLowerCase()))
  if (repositories.some(repo => !allowed.has(repo.key))) throw new ActionFailureError('projectRepositoryDenied')
}

/** The first submission fixes the checkout set even if the Foreman answers before delegating. */
export function readThreadRepositories(userId: string, workspaceId: string, environmentId: string,
  keys?: string[], primary?: string, delivery = false) {
  return withProjectResourceLease(userId, workspaceId, async tx => {
    const { rows: [row] } = await tx.execute<Pick<EnvironmentRow, 'configuration' | 'repositories'> & {
      mode: string | null; allowed: string[] | null
    }>(sql`SELECT e.configuration,e.repositories,p.mode,p."repositoryKeys" AS allowed
      FROM workspace_environments e LEFT JOIN workspace_repository_policies p ON p."workspaceId"=e."workspaceId"
      WHERE e.id=${environmentId} AND e."workspaceId"=${workspaceId} AND e."archivedAt" IS NULL AND ${visibleEnvironment(userId)}`)
    const config = environmentConfiguration.safeParse(row?.configuration)
    if (!row || !config.success || !environmentRepositories.safeParse(row.repositories ?? []).success)
      throw new ActionFailureError('projectEnvironmentUnavailable')
    const configured = environmentRepositoryRows({ ...row, configuration: config.data })
    // A legacy single-target Task can name an external repository under its own admission policy.
    if (delivery && primary && !keys && !configured.some(repo => repo.key === primary)) return
    const selected = configured.filter(repo => keys ? keys.includes(repo.key) : repo.clone === 'start' || repo.key === primary)
    if ((keys && selected.length !== keys.length) || (primary && !selected.some(repo => repo.key === primary)) ||
        (row.mode === 'restricted' && selected.some(repo => !row.allowed?.includes(repo.key))))
      throw new ActionFailureError('projectRepositoryDenied')
    const repositories = selected.map(({ key, baseBranch }) => ({ key, baseBranch }))
    await assertThreadRepositoryAccess(userId, repositories)
    return { repositories, repositoryKey: primary ?? selected.find(repo => repo.primary)?.key ?? (selected.length === 1 ? selected[0].key : undefined) }
  }, true)
}

/** Read the workspace's restricted repository allowlist (`null` when unrestricted). Releases short lease immediately when not already held. */
export function readWorkspaceAllowedRepositoryKeys(userId: string, workspaceId: string, requireExisting = false): Promise<Set<string> | null> {
  return withProjectResourceLease(userId, workspaceId, async tx => {
    const { rows: [policy] } = await tx.execute<{ mode: string | null; allowed: string[] | null }>(
      sql`SELECT mode, "repositoryKeys" AS allowed FROM workspace_repository_policies WHERE "workspaceId"=${workspaceId}`,
    )
    return policy?.mode === 'restricted' ? new Set(policy.allowed ?? []) : null
  }, requireExisting)
}

/** Verify workspace repository policy admits every requested repository key under an active resource lease. */
export async function assertWorkspaceRepositoryPolicy(userId: string, workspaceId: string, keys: readonly string[]) {
  if (!keys.length) return
  const allowed = await readWorkspaceAllowedRepositoryKeys(userId, workspaceId, true)
  if (allowed && keys.some(key => !allowed.has(key))) {
    throw new ActionFailureError('projectRepositoryDenied')
  }
}

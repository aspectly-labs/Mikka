import 'server-only'
import { pool } from '@/lib/db'
import { withPoolTransaction } from '@/lib/db/pool-transaction'
import { remainingRequestBudget, type RequestBudget } from '../request-budget'

export interface DiscoveredGitHubRepository {
  id: string
  installationId: string
  fullName: string
}

const isPositiveSafeInt = (value: string): number | null => {
  if (!/^[1-9]\d{0,15}$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

/**
 * Mirrors cloud_github_repositories sync (lib/github/cloud.ts) for direct
 * GitHub App repository discovery so workspace availability checks see freshly
 * connected and installed repositories without waiting for a run token exchange.
 */
export async function syncUserRepositoryInstallations(
  userId: string,
  githubAccountId: string,
  repositories: readonly DiscoveredGitHubRepository[],
  budget?: RequestBudget,
): Promise<void> {
  const deduped = new Map<string, { installationId: number; repositoryId: number }>()
  for (const repo of repositories) {
    const installationId = isPositiveSafeInt(repo.installationId)
    const repositoryId = isPositiveSafeInt(repo.id)
    if (installationId === null || repositoryId === null) continue
    const remoteKey = `v2/github.com/${repo.fullName.toLowerCase()}`
    if (!deduped.has(remoteKey)) deduped.set(remoteKey, { installationId, repositoryId })
  }
  const remoteKeys = [...deduped.keys()]
  const installationIds = remoteKeys.map(key => deduped.get(key)!.installationId)
  const repositoryIds = remoteKeys.map(key => deduped.get(key)!.repositoryId)

  await withPoolTransaction(pool, async client => {
    if (budget) {
      const timeout = String(Math.min(2000, Math.max(100, remainingRequestBudget(budget))))
      await client.query("SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$1,true)", [timeout])
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mikka_github_repo_installations:'||$1,0))", [userId])
    await client.query(
      'DELETE FROM github_repository_installations WHERE "userId"=$1 AND NOT ("remoteKey"=ANY($2::text[]))',
      [userId, remoteKeys],
    )
    if (remoteKeys.length) {
      await client.query(
        `INSERT INTO github_repository_installations ("userId","remoteKey","githubAccountId","installationId","repositoryId","verifiedAt")
         SELECT $1, r.remote_key, $2, r.installation_id, r.repository_id, now()
         FROM unnest($3::text[], $4::bigint[], $5::bigint[]) AS r(remote_key, installation_id, repository_id)
         ON CONFLICT ("userId","remoteKey") DO UPDATE SET
           "githubAccountId"=EXCLUDED."githubAccountId",
           "installationId"=EXCLUDED."installationId",
           "repositoryId"=EXCLUDED."repositoryId",
           "verifiedAt"=EXCLUDED."verifiedAt"`,
        [userId, githubAccountId, remoteKeys, installationIds, repositoryIds],
      )
    }
  })
}

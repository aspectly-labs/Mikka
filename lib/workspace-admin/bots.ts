import 'server-only'
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db, pool } from '@/lib/db'
import { agentRuns, bots, githubRepositoryInstallations, WORKSPACE_BOT_MODELS, workspaceSettings, type WorkspaceBotModel } from '@/lib/db/schema'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { requireWorkspace, WorkspaceError } from '@/lib/workspace-access'
import { workspaceDb } from '@/lib/workspace-db'
import { projectWorkspaceBotRow } from '@/lib/bot-projection'

export interface BotDefaults { defaultModel: WorkspaceBotModel | null; defaultRepository: string | null }
export interface BotDefaultOptions extends BotDefaults {
  /** 'mikka' is Mikka's hosted model; 'codex' / 'claude' use the bot owner's connected subscription. */
  models: readonly WorkspaceBotModel[]
  /** owner/repo remote keys from the GitHub App installations of the workspace's active members. */
  repositories: string[]
}

export const botDefaultsInput = z.object({
  defaultModel: z.enum(WORKSPACE_BOT_MODELS).nullable().optional(),
  defaultRepository: z.string().trim().min(1).max(300).nullable().optional(),
}).strict()

async function activeMembers(workspaceId: string) {
  return workspaceDb.select({ userId: workspaceMembers.userId, role: workspaceMembers.role }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.status, 'active')))
}

async function activeMemberIds(workspaceId: string) {
  return (await activeMembers(workspaceId)).map(row => row.userId)
}

async function workspaceAllowedRepositoryKeys(workspaceId: string): Promise<Set<string> | null> {
  const { rows: [policy] } = await workspaceDb.execute<{ mode: string | null; allowed: string[] | null }>(
    sql`SELECT mode, "repositoryKeys" AS allowed FROM workspace_repository_policies WHERE "workspaceId"=${workspaceId}`,
  )
  return policy?.mode === 'restricted' ? new Set(policy.allowed ?? []) : null
}

async function cachedInstalledRepositories(members: readonly string[]) {
  if (!members.length) return []
  const rows = await db.selectDistinct({ remoteKey: githubRepositoryInstallations.remoteKey }).from(githubRepositoryInstallations)
    .where(inArray(githubRepositoryInstallations.userId, [...members])).orderBy(asc(githubRepositoryInstallations.remoteKey))
  const cloud = await pool.query<{ remote_key: string }>(`SELECT DISTINCT r.remote_key FROM cloud_github_repositories r
    WHERE r.user_id=ANY($1::text[]) AND EXISTS(SELECT 1 FROM cloud_service_bindings b JOIN cloud_service_registration s ON s.server_id=b.server_id
      WHERE b.revoked=false AND 'github'=ANY(b.scopes) AND (b.owner='user:'||r.user_id OR b.owner='server'))`, [[...members]])
  return [...new Set([...rows.map(row => row.remoteKey), ...cloud.rows.map(row => row.remote_key)])].sort()
}

async function installedRepositories(workspaceId: string) {
  const members = await activeMemberIds(workspaceId)
  if (!members.length) return []
  const allowed = await workspaceAllowedRepositoryKeys(workspaceId)
  const repositories = await cachedInstalledRepositories(members)
  return allowed ? repositories.filter(repo => allowed.has(repo)) : repositories
}

const REPO_SYNC_COOLDOWN_MS = 60_000
const REPO_SYNC_CACHE_MAX = 4_096
const actorSyncInFlight = new Map<string, Promise<void>>()
const actorLastSyncedAt = new Map<string, number>()

function pruneActorSyncCooldown(now: number) {
  if (actorLastSyncedAt.size < REPO_SYNC_CACHE_MAX) return
  for (const [key, at] of actorLastSyncedAt) {
    if (now - at >= REPO_SYNC_COOLDOWN_MS) actorLastSyncedAt.delete(key)
  }
  while (actorLastSyncedAt.size >= REPO_SYNC_CACHE_MAX) {
    const oldest = actorLastSyncedAt.keys().next().value
    if (oldest === undefined) break
    actorLastSyncedAt.delete(oldest)
  }
}

async function refreshActorRepositoryInstallations(actorId: string): Promise<boolean> {
  const [{ linkedGitHubAccountId }, { useCloudGitHub }, { CloudServiceError }] = await Promise.all([
    import('@/lib/github/repository-installation'),
    import('@/lib/github/cloud'),
    import('@/lib/cloud-services/errors'),
  ])
  let cloudConnected = false
  try {
    cloudConnected = await useCloudGitHub(actorId)
  } catch (error) {
    if (error instanceof CloudServiceError && ['cloud_not_connected', 'cloud_scope_missing', 'cloud_server_revoked'].includes(error.code)) {
      cloudConnected = false
    } else {
      throw error
    }
  }
  const linkedAccount = cloudConnected ? null : await linkedGitHubAccountId(actorId)
  if (!cloudConnected && !linkedAccount) return false
  const { listRepositoriesForUser, GitHubAccessError } = await import('@/lib/github/user-access')
  try {
    await listRepositoriesForUser(actorId, { budget: { deadline: Date.now() + 10_000 } })
    return true
  } catch (error) {
    if (error instanceof GitHubAccessError && (error.status < 500 || error.code === 'githubNotConfigured')) return true
    if (error instanceof CloudServiceError && ['cloud_not_connected', 'cloud_scope_missing', 'cloud_server_revoked'].includes(error.code)) return true
    throw error
  }
}

function refreshActorRepositoryInstallationsCoalesced(actorId: string): Promise<void> {
  const existing = actorSyncInFlight.get(actorId)
  if (existing) return existing
  const now = Date.now()
  const lastSynced = actorLastSyncedAt.get(actorId)
  if (lastSynced !== undefined && now - lastSynced < REPO_SYNC_COOLDOWN_MS) return Promise.resolve()
  const task = refreshActorRepositoryInstallations(actorId)
    .then(attempted => {
      if (!attempted) return
      const doneAt = Date.now()
      pruneActorSyncCooldown(doneAt)
      actorLastSyncedAt.set(actorId, doneAt)
    })
    .finally(() => {
      if (actorSyncInFlight.get(actorId) === task) actorSyncInFlight.delete(actorId)
    })
  actorSyncInFlight.set(actorId, task)
  return task
}

/**
 * Warms github_repository_installations / cloud_github_repositories from live
 * GitHub when a requested workspace repository is absent from the DB cache.
 * Must be called OUTSIDE any DB transaction so external HTTP never holds locks.
 */
export async function ensureWorkspaceRepositoriesSynced(
  workspaceId: string,
  actorId: string,
  repositories: readonly string[],
  options: { requireAdmin?: boolean } = {},
): Promise<void> {
  const unique = [...new Set(repositories.filter(Boolean))]
  if (!unique.length) return
  const members = await activeMembers(workspaceId)
  const actor = members.find(member => member.userId === actorId)
  if (!actor) return
  if (options.requireAdmin && actor.role !== 'admin') return
  const allowed = await workspaceAllowedRepositoryKeys(workspaceId)
  const candidates = allowed ? unique.filter(repo => allowed.has(repo)) : unique
  if (!candidates.length) return
  const cached = new Set(await cachedInstalledRepositories(members.map(member => member.userId)))
  if (candidates.every(repo => cached.has(repo))) return
  await refreshActorRepositoryInstallationsCoalesced(actorId)
}

/** True when workspace repository policy admits `repository` and an active member's installation cache has it. Lock-safe (DB only). */
export async function repositoryAvailable(workspaceId: string, repository: string): Promise<boolean> {
  const members = await activeMemberIds(workspaceId)
  if (!members.length) return false
  const allowed = await workspaceAllowedRepositoryKeys(workspaceId)
  if (allowed && !allowed.has(repository)) return false
  return (await cachedInstalledRepositories(members)).includes(repository)
}

/** The stored defaults; createBot falls back to these. */
export async function workspaceBotDefaults(workspaceId: string): Promise<BotDefaults> {
  const [row] = await db.select({ defaultModel: workspaceSettings.defaultModel, defaultRepository: workspaceSettings.defaultRepository })
    .from(workspaceSettings).where(eq(workspaceSettings.workspaceId, workspaceId)).limit(1)
  return { defaultModel: row?.defaultModel ?? null, defaultRepository: row?.defaultRepository ?? null }
}

/** 新 Bot 默认值 and what can be chosen. Any active member may read them. */
export async function botDefaultOptions(workspaceId: string): Promise<BotDefaultOptions> {
  const [defaults, repositories] = await Promise.all([workspaceBotDefaults(workspaceId), installedRepositories(workspaceId)])
  return { ...defaults, models: WORKSPACE_BOT_MODELS, repositories }
}

/** Admins only. A repository must be installed by an active member; null clears a default. */
export async function saveBotDefaults(actorId: string, workspaceId: string, input: z.input<typeof botDefaultsInput>): Promise<BotDefaults> {
  const values = botDefaultsInput.parse(input)
  if (values.defaultRepository) {
    await ensureWorkspaceRepositoriesSynced(workspaceId, actorId, [values.defaultRepository], { requireAdmin: true })
  }
  return workspaceDb.transaction(async tx => {
    await requireWorkspace(tx, workspaceId, actorId, true)
    if (values.defaultRepository && !(await repositoryAvailable(workspaceId, values.defaultRepository))) {
      throw new WorkspaceError('botDefaultRepositoryUnavailable')
    }
    const changes = { ...values, updatedAt: new Date() }
    const [row] = await db.insert(workspaceSettings).values({ workspaceId, ...changes })
      .onConflictDoUpdate({ target: workspaceSettings.workspaceId, set: changes })
      .returning({ defaultModel: workspaceSettings.defaultModel, defaultRepository: workspaceSettings.defaultRepository })
    return row
  })
}

export type WorkspaceBotView = ReturnType<typeof projectWorkspaceBotRow>

/** Every bot in the workspace with its live thread count. Any active member may read it. */
export async function workspaceBots(workspaceId: string): Promise<WorkspaceBotView[]> {
  const [rows, names] = await Promise.all([
    db.select({ id: bots.id, name: bots.name, color: bots.color, shape: bots.shape, ownerId: bots.ownerId, model: bots.model, environmentId: bots.environmentId })
      .from(bots).where(eq(bots.workspaceId, workspaceId)).orderBy(asc(bots.createdAt)),
    workspaceDb.select({ userId: workspaceMembers.userId, name: workspaceMembers.name }).from(workspaceMembers).where(eq(workspaceMembers.workspaceId, workspaceId)),
  ])
  if (!rows.length) return []
  const live = await db.select({ botId: agentRuns.botId, total: count() }).from(agentRuns)
    .where(and(inArray(agentRuns.botId, rows.map(row => row.id)), inArray(agentRuns.status, [...UNFINISHED_RUN_STATUSES]))).groupBy(agentRuns.botId)
  const threads = new Map(live.map(row => [row.botId, row.total]))
  const owners = new Map(names.map(row => [row.userId, row.name]))
  const environmentIds = [...new Set(rows.flatMap(row => row.environmentId ? [row.environmentId] : []))]
  const environments = new Map((environmentIds.length ? (await workspaceDb.execute<{ id: string; first: string | null }>(sql`select id,configuration->'repositoryKeys'->>0 as first
    from workspace_environments where "workspaceId"=${workspaceId} and "archivedAt" is null and scope='workspace' and id in (${sql.join(environmentIds.map(id => sql`${id}::uuid`), sql`,`)})`)).rows : []).map(row => [row.id, row.first]))
  return rows.map(row => projectWorkspaceBotRow({
    ...row,
    ownerName: row.ownerId === null ? null : owners.get(row.ownerId) ?? null,
    environmentRepository: row.environmentId ? environments.get(row.environmentId) ?? null : null,
    runningThreads: threads.get(row.id) ?? 0,
  }))
}

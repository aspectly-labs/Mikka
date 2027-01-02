import 'server-only'
import { sql } from 'drizzle-orm'
import { ActionFailureError } from '@/lib/action-error'
import { workspaceDb } from '@/lib/workspace-db'

export interface BotEnvironmentRef {
  workspaceId: string
  environmentId: string | null
}

/** Called only when neither the user nor an existing task supplied a repository. */
export async function ownedBotRepository(ownerId: string, workspaceId: string, botId: string) {
  const { pool } = await import('@/lib/db')
  const { readOwnedBotEnvironment } = await import('./tenant-data/bot-ownership')
  const bot = await readOwnedBotEnvironment(pool, { ownerId, workspaceId }, botId)
  return bot ? botRepository({ workspaceId, ...bot }) : null
}

/** A live Environment a Bot can bind, as the New Bot window and Bot profile list it. */
export interface BotEnvironmentOption {
  id: string
  name: string
  repositoryKeys: string[]
  configuredRepositoryKeys: string[]
}

const keysOf = (value: unknown) => Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : []

/** The repositories of a live Environment in this workspace, or null when it is missing or archived. */
async function environmentRepositories(workspaceId: string, environmentId: string): Promise<string[] | null> {
  const { rows: [row] } = await workspaceDb.execute<{ repositoryKeys: unknown }>(sql`select configuration->'repositoryKeys' as "repositoryKeys"
    from workspace_environments where id=${environmentId} and "workspaceId"=${workspaceId} and "archivedAt" is null and scope='workspace'`)
  if (!row) return null
  return keysOf(row.repositoryKeys)
}

// A personal Environment can never be shared by a workspace Bot.
export async function botEnvironmentOptions(workspaceId: string): Promise<BotEnvironmentOption[]> {
  const { environmentRepositoryRows } = await import('./project-resources/environment-persistence')
  const { rows } = await workspaceDb.execute<Pick<import('./project-resources/environment-persistence').EnvironmentRow, 'id' | 'name' | 'configuration' | 'repositories'>>(
    sql`select id,name,configuration,repositories from workspace_environments
      where "workspaceId"=${workspaceId} and "archivedAt" is null and scope='workspace' order by "createdAt",id`)
  return rows.map(row => {
    const repositories = environmentRepositoryRows(row)
    return { id: row.id, name: row.name, repositoryKeys: repositories.filter(repo => repo.clone === 'start').map(repo => repo.key),
      configuredRepositoryKeys: repositories.map(repo => repo.key) }
  })
}

// An empty live Environment allows repository-free work. A missing binding does not.
export async function botRepository(bot: BotEnvironmentRef): Promise<string | null> {
  const keys = bot.environmentId && await environmentRepositories(bot.workspaceId, bot.environmentId)
  if (!keys) throw new ActionFailureError('botEnvironmentUnavailable')
  return keys[0] ?? null
}

/**
 * A writer's check: the Environment is a live shared one of this workspace and
 * the person binding it may use it, through the same workspace access every
 * Environment read takes (lib/project-resources/store.ts readableEnvironment).
 */
export async function assertBotEnvironment(actorId: string, workspaceId: string, environmentId: string): Promise<void> {
  const { readableEnvironment } = await import('@/lib/project-resources/store')
  const readable = await readableEnvironment(actorId, workspaceId, environmentId, { shared: true }).catch((error: unknown) => {
    if (error instanceof ActionFailureError && error.code === 'workspaceAccessDenied') return false
    throw error
  })
  if (!readable) throw new ActionFailureError('botEnvironmentUnavailable')
}

import 'server-only'
import { sql } from 'drizzle-orm'
import { ActionFailureError } from '@/lib/action-error'
import { projectBotDispatchEnvironment } from '@/lib/bot-projection'
import { projectRepositoryKey } from '@/lib/project-resources/contracts'
import { workspaceDb } from '@/lib/workspace-db'

export interface BotEnvironmentRef {
  workspaceId: string
  environmentId: string | null
  /** Retired column (drizzle/20261120044916): read only when the Bot has no Environment yet. */
  repository: string | null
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

/** The workspace's live shared Environments, oldest first: the first is the workspace default (scripts/bot-environment-backfill.mjs).
 * A Bot works for the whole workspace, so a personal 「仅我」 environment is never one of its options. */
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

function repositoryKeyFromInput(repository: string | null | undefined): string | null {
  const value = repository?.trim().toLowerCase().replace(/\.git$/, '')
  if (!value) return null
  const candidate = value.startsWith('v2/')
    ? value
    : /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/.test(value)
      ? `v2/github.com/${value}`
      : null
  if (!candidate) return null
  const parsed = projectRepositoryKey.safeParse(candidate)
  return parsed.success ? parsed.data : null
}

/**
 * The Environment a new Bot binds when the person picked none: the oldest one
 * listing `repository` (an older client's 仓库 choice or the workspace's 新 Bot
 * 默认值), else the workspace default. A workspace with no Environment gets a
 * Default one now, listing that repository, so a new Bot always has one
 * (lib/project-resources/store.ts ensureBotEnvironment).
 */
export async function defaultBotEnvironment(ownerId: string, workspaceId: string, repository?: string | null): Promise<string> {
  const options = await botEnvironmentOptions(workspaceId)
  const key = repositoryKeyFromInput(repository)
  const chosen = (key ? options.find(option => option.repositoryKeys.includes(key)) : undefined)?.id ?? options[0]?.id
  if (chosen) return chosen
  const { ensureBotEnvironment } = await import('@/lib/project-resources/store')
  return ensureBotEnvironment(ownerId, workspaceId, 'Default', key ? [key] : [])
}

/**
 * The repository a Bot's work starts in: its Environment's first repository.
 * A Bot not yet moved to an Environment, or whose Environment is gone, keeps
 * its retired `repository` value until scripts/bot-environment-backfill.mjs runs.
 */
export async function botRepository(bot: BotEnvironmentRef): Promise<string | null> {
  const effective = projectBotDispatchEnvironment(bot)
  if (effective.environmentId) {
    const keys = await environmentRepositories(bot.workspaceId, effective.environmentId)
    if (keys) return keys[0] ?? null
  }
  return effective.repository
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

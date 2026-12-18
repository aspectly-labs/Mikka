import 'server-only'
import { z } from 'zod'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { ActionFailureError } from '@/lib/action-error'
import type { PoolClient } from 'pg'
import { db, pool, withDatabaseClient, withDatabaseTransaction } from '@/lib/db'
import { bots, coordinatorBots, WORKSPACE_BOT_MODELS } from '@/lib/db/schema'
import { ACCEPTED_BOT_SHAPES, DEFAULT_BOT_COLOR, isStoredBotColor } from '@/lib/bot-shapes'
import { defaultBotEnvironment } from '@/lib/bot-environment'
import type { BotSettingsInput } from '@/lib/bot-settings'
import { aliasConflict, assertBotSettings, botSettingsColumns, parseBotSettings } from '@/lib/bot-settings-store'
import { repositoryAvailable, workspaceBotDefaults } from '@/lib/workspace-admin/bots'
import { botListChanged } from './live/lists'
import { withTaskWorkspace } from './task-workspace'
import { initializeWorkVisibility, readWorkCreationPolicy, workCreationVisibility } from './settings/work-creation'

export interface CreateBotInput extends BotSettingsInput {
  name: string
  color?: string
  shape: string
  model?: string | null
  /** An older client's 仓库 choice: the Bot binds the Environment that lists it. Never stored on the Bot. */
  repository?: string | null
  /** Omitted uses the owner's workspace-scoped default and creation policy. */
  visibility?: 'shared' | 'private'
  /** Members who follow the Bot from the start. */
  subscribers?: string[]
}

/** Resolve the same workspace binding before or during ordinary Bot onboarding. */
export async function ownedBotDefaultEnvironment(ownerId: string, workspaceId: string, repository?: string | null) {
  return defaultBotEnvironment(ownerId, workspaceId, repository === undefined
    ? (await workspaceBotDefaults(workspaceId)).defaultRepository : repository)
}

/**
 * 新建 Bot, for the web's action and the iOS app's route: a name, a colour and
 * a shape, and Captain's settings (decision 2026-11-19-2105): the Environment
 * it works in, where it and its tasks run, its default Agent and profile, its
 * alias, access and followers. `model` defaults to the workspace's 新 Bot 默认值;
 * without an Environment the Bot binds the one listing the workspace's default
 * repository, else the workspace default Environment, made now when there is
 * none. The Bot row, its access and its followers are one transaction.
 */
export async function createOwnedBot(owner: { ownerId: string; workspaceId: string }, input: CreateBotInput, options: { seed?: true; requestId?: string; existing?: PoolClient } = {}) {
  const { name, color, shape, model: requestedModel, repository: requestedRepository, visibility, subscribers, ...rest } = input
  const parsed = z.object({
    name: z.string().trim().min(1).max(60), color: z.string().refine(isStoredBotColor).default(DEFAULT_BOT_COLOR), shape: z.enum(ACCEPTED_BOT_SHAPES),
    model: z.enum(WORKSPACE_BOT_MODELS).nullable().optional(), repository: z.string().trim().min(1).max(300).nullable().optional(),
    visibility: z.enum(['shared', 'private']).optional(),
  }).safeParse({ name, color, shape, model: requestedModel, repository: requestedRepository, visibility })
  if (!parsed.success) throw new ActionFailureError(parsed.error.issues[0]?.path[0] === 'name' ? 'validationNameRequired' : 'validationGeneric')
  const { model, repository, visibility: access, ...look } = parsed.data
  const settings = parseBotSettings(rest)
  if (settings.environmentId === null) throw new ActionFailureError('botEnvironmentUnavailable')
  // A bot works only in a repository the workspace has installed; never trust the client's choice.
  if (repository && !(await repositoryAvailable(owner.workspaceId, repository))) throw new ActionFailureError('botDefaultRepositoryUnavailable')
  await assertBotSettings(pool, owner, settings)
  const actor = { userId: owner.ownerId, workspaceId: owner.workspaceId }
  const access_ = await import('@/lib/bot-access')
  const defaults = model === undefined || (!settings.environmentId && repository === undefined) ? await workspaceBotDefaults(owner.workspaceId) : null
  // Every new Bot has an Environment: the one picked, else the default (made now in a workspace with none).
  const environmentId = settings.environmentId
    ?? await ownedBotDefaultEnvironment(owner.ownerId, owner.workspaceId, repository === undefined ? defaults!.defaultRepository : repository)
  const bot = { id: options.requestId ?? crypto.randomUUID(), ...look }
  // The Bot, its access and its followers commit together or not at all.
  const write = async (tx: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
    if (options.seed) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'coordinator-bot:' + owner.ownerId + ':' + owner.workspaceId},0))`)
      const [existing] = await tx.select({ id: bots.id, name: bots.name, color: bots.color, shape: bots.shape }).from(bots)
        .where(and(eq(bots.ownerId, owner.ownerId), eq(bots.workspaceId, owner.workspaceId), isNull(bots.archivedAt)))
        .orderBy(bots.createdAt, bots.id).limit(1)
      if (existing) return existing
      const [onboarded] = await tx.select({ owner: coordinatorBots.ownerId }).from(coordinatorBots)
        .where(and(eq(coordinatorBots.ownerId, owner.ownerId), eq(coordinatorBots.workspaceId, owner.workspaceId))).limit(1)
      if (onboarded) throw new ActionFailureError('botNotFound')
    }
    const policy = await readWorkCreationPolicy(tx, actor)
    // Refuse policy or follower input before the row exists; the WS lease is
    // held until this Bot and its existing ACL trigger commit together.
    await access_.assertBotAccessInput(actor, access ?? policy.effectiveVisibility, subscribers ?? [])
    workCreationVisibility(policy, access)
    try {
      const insert = tx.insert(bots).values({ ...bot, ...owner, ...botSettingsColumns(settings), environmentId, model: model === undefined ? defaults!.defaultModel : model })
      if (!options.requestId) await insert
      else if (!(await insert.onConflictDoNothing({ target: bots.id }).returning({ id: bots.id })).length) {
        const [same] = await tx.select({ id: bots.id, name: bots.name, color: bots.color, shape: bots.shape }).from(bots)
          .where(and(eq(bots.id, bot.id), eq(bots.ownerId, owner.ownerId), eq(bots.workspaceId, owner.workspaceId), eq(bots.name, bot.name)))
        if (!same) throw new ActionFailureError('submissionConflict')
        return same
      }
    } catch (error) {
      if (error instanceof ActionFailureError) throw error
      if (aliasConflict(error)) throw new ActionFailureError('botAliasTaken', undefined, undefined, { cause: error })
      // 23505 is the per-person, per-workspace name index.
      const failure = error as { code?: string; cause?: { code?: string } }
      if (failure.code === '23505' || failure.cause?.code === '23505') throw new ActionFailureError('botDuplicateName', undefined, undefined, { cause: error })
      throw new ActionFailureError('validationGeneric', undefined, undefined, { cause: error })
    }
    await initializeWorkVisibility(tx, actor, { kind: 'bot', id: bot.id, visibility: access })
    if (options.seed) await tx.insert(coordinatorBots).values({ ...owner, botId: bot.id })
    await botListChanged(tx, bot.id)
    // Access and followers need the Bot's policy row, which its insert registered.
    if (subscribers?.length) await access_.setBotSubscribers(actor, bot.id, subscribers)
    return bot
  }
  return withTaskWorkspace(owner.ownerId, owner.workspaceId, () => options.existing
    ? withDatabaseClient(options.existing, () => write(db))
    : db.transaction(tx => withDatabaseTransaction(tx, () => write(tx))))
}

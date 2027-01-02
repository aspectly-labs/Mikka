import 'server-only'
import { z } from 'zod'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool, withDatabaseTransaction } from '@/lib/db'
import { bots, coordinatorBots, WORKSPACE_BOT_MODELS } from '@/lib/db/schema'
import { ACCEPTED_BOT_SHAPES, DEFAULT_BOT_COLOR, isStoredBotColor } from '@/lib/bot-shapes'
import type { BotSettingsInput } from '@/lib/bot-settings'
import { botConflict, assertBotSettings, assertBotWorkerDefaults, botSettingsColumns, parseBotSettings } from '@/lib/bot-settings-store'
import { workspaceBotDefaults } from '@/lib/workspace-admin/bots'
import { botListChanged } from './live/lists'
import type { MainTransaction } from '@/lib/workspace-admin/general'
import { withTaskWorkspace, type WorkspaceTransaction } from './task-workspace'
import { initializeWorkVisibility, readWorkCreationPolicy, workCreationVisibility } from './settings/work-creation'

export interface CreateBotInput extends BotSettingsInput {
  name: string
  color?: string
  shape: string
  model?: string | null
  /** Omitted uses the owner's workspace-scoped default and creation policy. */
  visibility?: 'shared' | 'private'
  /** Members who follow the Bot from the start. */
  subscribers?: string[]
}

// Only first-use onboarding can create a paired Environment instead of supplying its ID.
export async function createOwnedBot(owner: { ownerId: string; workspaceId: string }, input: CreateBotInput, options: { seed?: true; requestId?: string } = {}) {
  const { name, color, shape, model: requestedModel, visibility, subscribers, ...rest } = input
  const parsed = z.object({
    name: z.string().trim().min(1).max(60), color: z.string().refine(isStoredBotColor).default(DEFAULT_BOT_COLOR), shape: z.enum(ACCEPTED_BOT_SHAPES),
    model: z.enum(WORKSPACE_BOT_MODELS).nullable().optional(),
    visibility: z.enum(['shared', 'private']).optional(),
  }).safeParse({ name, color, shape, model: requestedModel, visibility })
  if (!parsed.success) throw new ActionFailureError(parsed.error.issues[0]?.path[0] === 'name' ? 'validationNameRequired' : 'validationGeneric')
  const { model, visibility: access, ...look } = parsed.data
  if (rest.environmentId === null || (!rest.environmentId && !options.seed)) throw new ActionFailureError('botEnvironmentUnavailable')
  const settings = parseBotSettings(rest)
  await assertBotSettings(pool, owner, settings)
  const actor = { userId: owner.ownerId, workspaceId: owner.workspaceId }
  const access_ = await import('@/lib/bot-access')
  const selectedModel = model === undefined ? (await workspaceBotDefaults(owner.workspaceId)).defaultModel : model
  const bot = { id: options.requestId ?? crypto.randomUUID(), ...look, factoryName: options.seed ? null : look.name }
  // The Bot, its access and its followers commit together or not at all.
  const write = (tx: MainTransaction, workspaceTx: WorkspaceTransaction) => withDatabaseTransaction(tx, async () => {
    if (options.seed) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'coordinator-bot:' + owner.ownerId + ':' + owner.workspaceId},0))`)
      const [existing] = await tx.select({ id: bots.id, name: bots.name, factoryName: bots.factoryName, color: bots.color, shape: bots.shape }).from(bots)
        .where(and(eq(bots.ownerId, owner.ownerId), eq(bots.workspaceId, owner.workspaceId), isNull(bots.archivedAt)))
        .orderBy(bots.createdAt, bots.id).limit(1)
      if (existing) return existing
      const [onboarded] = await tx.select({ owner: coordinatorBots.ownerId }).from(coordinatorBots)
        .where(and(eq(coordinatorBots.ownerId, owner.ownerId), eq(coordinatorBots.workspaceId, owner.workspaceId))).limit(1)
      if (onboarded) throw new ActionFailureError('botNotFound')
    }
    await assertBotWorkerDefaults(tx, owner, settings)
    const policy = await readWorkCreationPolicy(tx, actor)
    // Refuse policy or follower input before the row exists; the WS lease is
    // held until this Bot and its existing ACL trigger commit together.
    await access_.assertBotAccessInput(actor, access ?? policy.effectiveVisibility, subscribers ?? [])
    workCreationVisibility(policy, access)
    const environmentId = settings.environmentId
      ?? await (await import('./project-resources/store')).createSeedBotEnvironment(workspaceTx, owner.ownerId, owner.workspaceId)
    try {
      const insert = tx.insert(bots).values({ ...bot, ...owner, ...botSettingsColumns(settings), environmentId, model: selectedModel })
      if (!options.requestId) await insert
      else if (!(await insert.onConflictDoNothing({ target: bots.id }).returning({ id: bots.id })).length) {
        const [same] = await tx.select({ id: bots.id, name: bots.name, factoryName: bots.factoryName, color: bots.color, shape: bots.shape }).from(bots)
          .where(and(eq(bots.id, bot.id), eq(bots.ownerId, owner.ownerId), eq(bots.workspaceId, owner.workspaceId), eq(bots.name, bot.name), eq(bots.environmentId, environmentId)))
        if (!same) throw new ActionFailureError('submissionConflict')
        return same
      }
    } catch (error) {
      if (error instanceof ActionFailureError) throw error
      throw botConflict(error) ?? new ActionFailureError('validationGeneric', undefined, undefined, { cause: error })
    }
    await initializeWorkVisibility(tx, actor, { kind: 'bot', id: bot.id, visibility: access })
    if (options.seed) await tx.insert(coordinatorBots).values({ ...owner, botId: bot.id })
    await botListChanged(tx, bot.id)
    // Access and followers need the Bot's policy row, which its insert registered.
    if (subscribers?.length) await access_.setBotSubscribers(actor, bot.id, subscribers)
    return bot
  })
  if (options.seed && !settings.environmentId) {
    // A seed must commit its paired Environment before publishing the Bot.
    const { withWorkspaceConnection, workspaceTransactionKey, withoutWorkspaceTransaction } = await import('./workspace-db')
    const seed = () => withWorkspaceConnection(() => db.transaction(tx =>
      withTaskWorkspace(owner.ownerId, owner.workspaceId, (_workspace, workspaceTx) => write(tx, workspaceTx))))
    return workspaceTransactionKey() ? withoutWorkspaceTransaction(seed) : seed()
  }
  return withTaskWorkspace(owner.ownerId, owner.workspaceId, (_workspace, workspaceTx) => db.transaction(tx => write(tx, workspaceTx)))
}

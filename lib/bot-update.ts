import { and, eq, isNull, or, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { ACCEPTED_BOT_SHAPES, BOT_NAME_MAX, isStoredBotColor } from '@/lib/bot-shapes'
import type { BotSettingsInput } from '@/lib/bot-settings'
import { botConflict, assertBotSettings, assertBotWorkerDefaults, botSettingsColumns, parseBotSettings } from '@/lib/bot-settings-store'
import { db, pool } from '@/lib/db'
import { bots } from '@/lib/db/schema'
import { botGroupsChanged, botListChanged } from './live/lists'
import { botGroupChatsChanged } from './live/groups'

const patchSchema = z.object({
  botId: z.uuid(),
  name: z.string().trim().min(1).max(BOT_NAME_MAX).optional(),
  factoryName: z.string().trim().min(1).max(BOT_NAME_MAX).nullable().optional(),
  color: z.string().refine(isStoredBotColor).optional(),
  shape: z.enum(ACCEPTED_BOT_SHAPES).optional(),
  publicRole: z.string().trim().max(2000).optional(),
})

export interface UpdateBotInput extends BotSettingsInput { botId: string; name?: string; factoryName?: string | null; color?: string; shape?: string; publicRole?: string }

const returned = { id: bots.id, name: bots.name, factoryName: bots.factoryName, color: bots.color, shape: bots.shape, publicRole: bots.publicRole }

/**
 * Renames a bot, changes its look, or its Captain settings (Bot Profile:
 * Alias, Description, Environment, Tasks run on, Default agent). Only its
 * owner, in the workspace it was made in, may change it; any other bot reads
 * as not found. Each setting's reference is checked against the owner.
 */
export async function updateOwnedBot(owner: { ownerId: string; workspaceId: string }, input: UpdateBotInput) {
  const { botId: id, name, factoryName, color, shape, publicRole, ...rest } = input
  const parsed = patchSchema.safeParse({ botId: id, name, factoryName, color, shape, publicRole })
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    if (issue?.path[0] === 'botId') throw new ActionFailureError('botNotFound')
    if (issue?.path[0] === 'name' || issue?.path[0] === 'factoryName') throw new ActionFailureError(issue.code === 'too_big' ? 'botNameTooLong' : 'validationNameRequired')
    throw new ActionFailureError('validationGeneric')
  }
  const { botId, ...look } = parsed.data
  const patch = Object.fromEntries(Object.entries(look).filter(([, value]) => value !== undefined))
  const settings = botSettingsColumns(parseBotSettings(rest))
  if (!Object.keys(patch).length && !Object.keys(settings).length) throw new ActionFailureError('validationGeneric')
  // A stale profile assignment or clear must also lose to an archive that
  // commits between the ownership check and the write.
  const owned = and(eq(bots.id, botId), eq(bots.ownerId, owner.ownerId), eq(bots.workspaceId, owner.workspaceId),
    settings.defaultProfileId !== undefined || settings.defaultPlannerId !== undefined || settings.defaultReviewerId !== undefined ? isNull(bots.archivedAt) : undefined)
  const findMine = () => db.select({ id: bots.id }).from(bots).where(owned).limit(1)
  let binding: SQL | undefined
  if (Object.keys(settings).length) {
    // Not found before the settings' own refusals: another person's Bot reveals nothing.
    const [mine] = await findMine()
    if (!mine) throw new ActionFailureError('botNotFound')
    if (settings.environmentId !== undefined) {
      if (settings.environmentId === null) throw new ActionFailureError('botEnvironmentUnavailable')
      // Check on the write so two first binds cannot overwrite each other.
      binding = or(isNull(bots.environmentId), eq(bots.environmentId, settings.environmentId))
    }
    await assertBotSettings(pool, owner, settings)
  }
  let row: { id: string; name: string; color: string; shape: string; publicRole: string } | undefined
  try {
    const write = (executor: Pick<typeof db, 'update'>) => executor.update(bots)
      .set({ ...patch, ...settings, updatedAt: new Date() }).where(and(owned, binding)).returning(returned)
    const rows = settings.defaultPlannerId || settings.defaultProfileId || settings.defaultReviewerId
      ? await db.transaction(async tx => {
        await assertBotWorkerDefaults(tx, owner, settings)
        return write(tx)
      })
      : await write(db)
    row = rows[0]
  } catch (error) {
    throw botConflict(error) ?? error
  }
  if (!row) throw new ActionFailureError(binding && (await findMine()).length ? 'botEnvironmentUnavailable' : 'botNotFound')
  await botListChanged(db, botId)
  // Its name and look also stand in the groups it is in: their list rows (the group's avatar) and member lists.
  if (Object.keys(patch).some(key => key === 'name' || key === 'color' || key === 'shape')) {
    await botGroupsChanged(db, botId)
    await botGroupChatsChanged(db, botId)
  }
  return row
}

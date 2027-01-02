import 'server-only'
import type { Pool } from 'pg'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { factoryAgentProfiles } from '@/lib/db/agent-profile-schema'
import type { MainTransaction } from '@/lib/workspace-admin/general'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { readOwnedBotConfiguration } from './tenant-data/bot-ownership'
import { assertBotEnvironment } from '@/lib/bot-environment'
import { assertCaptainOnlyBotInput, projectOwnedBotSettings } from '@/lib/bot-projection'
import { botEffortSchema, botSettingsSchema, type BotSettings, type BotSettingsInput } from '@/lib/bot-settings'

type Query = Pick<Pool, 'query'>
export interface BotOwnerScope { ownerId: string; workspaceId: string }

/** Parse, or the one closed code a person sees. Refuses legacy Promote/Demote role keys fail-closed. */
export function parseBotSettings(input: BotSettingsInput): BotSettings {
  assertCaptainOnlyBotInput(input)
  const parsed = botSettingsSchema.safeParse(input)
  if (parsed.success) return parsed.data
  const first = parsed.error.issues[0]
  if (first?.path[0] === 'alias') throw new ActionFailureError('botAliasInvalid')
  if (first?.path[0] === 'instructions' && first.message === 'personalInstructionsTooLong') throw new ActionFailureError('personalInstructionsTooLong')
  throw new ActionFailureError('validationGeneric')
}

/**
 * A device the Bot may name: the owner's own local computer, enabled and not
 * removed, with the named Agent on it, while the owner is an active member of
 * this workspace. Devices belong to a person, not a workspace, so membership
 * is what ties one to the workspace.
 */
async function ownDevice(query: Query, owner: BotOwnerScope, deviceId: string, agentId?: string) {
  const { rowCount } = await query.query(`SELECT 1 FROM devices d WHERE d.id=$1 AND d."ownerId"=$2 AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
    AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM agents a WHERE a.id=$3 AND a."userId"=$2 AND a."deviceId"=d.id))`, [deviceId, owner.ownerId, agentId ?? null])
  if (!rowCount) return false
  const { workspaceDb } = await import('@/lib/workspace-db')
  const { workspaceMembers } = await import('@/lib/db/workspace-schema')
  const [member] = await workspaceDb.select({ id: workspaceMembers.userId }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, owner.workspaceId), eq(workspaceMembers.userId, owner.ownerId), eq(workspaceMembers.status, 'active'))).limit(1)
  return Boolean(member)
}

/**
 * The Environment is live here and the device and its Agent are the owner's.
 * Check Worker assignments under the same lock as the Bot write below.
 */
export async function assertBotSettings(query: Query, owner: BotOwnerScope, settings: BotSettings): Promise<void> {
  if (settings.environmentId) await assertBotEnvironment(owner.ownerId, owner.workspaceId, settings.environmentId)
  const target = settings.crewTarget
  if (target?.kind === 'device' && !await ownDevice(query, owner, target.deviceId, target.agentId)) throw new ActionFailureError('botTargetUnavailable')
  if (settings.runsOn?.kind === 'device' && !await ownDevice(query, owner, settings.runsOn.deviceId)) throw new ActionFailureError('botTargetUnavailable')
}

/** Lock referenced Workers until commit so a concurrent disable or archive
 * cannot leave a new assignment pointing at an already unavailable Worker. */
export async function assertBotWorkerDefaults(tx: MainTransaction, owner: BotOwnerScope, settings: BotSettings) {
  const choices = [
    [settings.defaultPlannerId, 'analyst'],
    [settings.defaultProfileId, 'implementer'],
    [settings.defaultReviewerId, 'reviewer'],
  ] as const
  const ids = choices.flatMap(([id]) => id ? [id] : [])
  if (!ids.length) return
  const { agentProfileDefinitionSchema, profileWorkerRole } = await import('@/lib/factory/agent-profile-definition')
  const profiles = factoryAgentProfiles
  const rows = await tx.select({ id: profiles.id, definition: profiles.definition }).from(profiles)
    .where(and(eq(profiles.ownerId, owner.ownerId), eq(profiles.workspaceId, owner.workspaceId),
      isNull(profiles.archivedAt), inArray(profiles.id, ids))).for('share')
  for (const [id, role] of choices) {
    if (!id) continue
    const saved = rows.find(row => row.id === id.toLowerCase())?.definition
    const profile = agentProfileDefinitionSchema.safeParse(saved)
    if (!saved?.enabled || !profile.success || profileWorkerRole(profile.data) !== role || (role === 'reviewer' && profile.data.conversationMode === 'persistent')) {
      throw new ActionFailureError('botTargetUnavailable')
    }
  }
}

/** The columns a parsed setting writes; undefined fields are left out. */
export function botSettingsColumns(settings: BotSettings): BotSettings {
  return Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined))
}

/** Alias uniqueness belongs to the workspace, name uniqueness to the Bot owner. */
export function botConflict(error: unknown) {
  const failure = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } }
  const code = failure.code ?? failure.cause?.code
  const constraint = failure.constraint ?? failure.cause?.constraint
  if (code === '23505' && constraint === 'bots_workspace_alias_key') return new ActionFailureError('botAliasTaken', undefined, undefined, { cause: error })
  if (failure.code === '23505' || failure.cause?.code === '23505') return new ActionFailureError('botDuplicateName', undefined, undefined, { cause: error })
}

/** The Bot Profile's settings, for its owner. */
export type OwnedBotSettings = ReturnType<typeof projectOwnedBotSettings>

/** Null for a Bot that is not the owner's here. */
export async function readOwnedBotSettings(query: Query, owner: BotOwnerScope, botId: string): Promise<OwnedBotSettings | null> {
  if (!z.uuid().safeParse(botId).success) return null
  const row = await readOwnedBotConfiguration(query, owner, botId)
  if (!row) return null
  return projectOwnedBotSettings(row)
}

/**
 * The reasoning effort of the Bot's chat model (New Bot's Model + effort);
 * null is the model's default. Kept beside the model choice, which it leaves as it is.
 */
export async function setBotModelEffort(owner: BotOwnerScope, botId: string, effort: string | null): Promise<void> {
  if (!z.uuid().safeParse(botId).success) throw new ActionFailureError('botNotFound')
  const parsed = botEffortSchema.nullable().safeParse(effort)
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  // Through `db`, so a caller's open transaction (a Bot create or PATCH) carries it.
  const [{ db }, { sql }] = await Promise.all([import('@/lib/db'), import('drizzle-orm')])
  const { rowCount } = await db.execute(sql`INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey",effort)
    SELECT "ownerId","workspaceId",id::text,${parsed.data} FROM bots WHERE id=${botId}::uuid AND "ownerId"=${owner.ownerId} AND "workspaceId"=${owner.workspaceId}::uuid AND "archivedAt" IS NULL
    ON CONFLICT ("ownerId","workspaceId","botKey") DO UPDATE SET effort=EXCLUDED.effort`)
  if (!rowCount) throw new ActionFailureError('botNotFound')
}

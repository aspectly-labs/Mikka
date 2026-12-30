import 'server-only'
import { eq, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { rpcSchemaHelpers } from './desktop-rpc/schema-primitives'
import { db } from '@/lib/db'
import { attentionSettings, PUSH_WHEN, userPreferences, users } from '@/lib/db/schema'
import { SEND_KEYS } from '@/lib/send-key'
import { ActionFailureError } from '@/lib/action-error'
import { setAttentionEnabled } from '@/lib/attention/store'
import { personalSettingValues } from '@/lib/settings/schema'
import { writePersonalSetting } from '@/lib/settings/runtime'

/**
 * The app's 通知, 偏好 and 记忆 settings (docs/design/mobile.md, "Settings";
 * docs/settings-backend/prefs.md). `proactive` (主动消息) is lib/attention's
 * switch. Archive days are a typed setting and the rest live in user_preferences.
 * Only suggestion ingestion and bootstrap apply historical source opt-outs.
 */
export interface Preferences {
  archiveIdleAfterDays: number
  proactive: boolean
  pushDecide: boolean
  pushReview: boolean
  pushFinished: boolean
  pushBriefing: boolean
  organizationInvitationEmails: boolean
  pushWhen: (typeof PUSH_WHEN)[number]
  memoryEnabled: boolean
  sendKey: (typeof SEND_KEYS)[number]
  personalInstructions: string
  /** 每日建议. Always false while memoryEnabled is false. */
  dailySuggestions: boolean
}

export const DEFAULT_PREFERENCES: Preferences = {
  archiveIdleAfterDays: 30, proactive: true, pushDecide: true, pushReview: true, pushFinished: true, pushBriefing: true, pushWhen: 'always', memoryEnabled: true,
  organizationInvitationEmails: true, sendKey: 'enter', personalInstructions: '', dailySuggestions: true,
}

export type PreferencesPatch = z.output<typeof rpcSchemaHelpers.preferences>

export type CoordinatorPromptPreferences = Pick<Preferences, 'memoryEnabled' | 'personalInstructions'>

/** Fresh prompt input only; notification and attention settings are not part of a model prompt. */
export async function readCoordinatorPromptPreferences(userId: string): Promise<CoordinatorPromptPreferences> {
  const [row] = await db.select({
    memoryEnabled: userPreferences.memoryEnabled,
    personalInstructions: userPreferences.personalInstructions,
  }).from(userPreferences).where(eq(userPreferences.userId, userId)).limit(1)
  return row ?? {
    memoryEnabled: DEFAULT_PREFERENCES.memoryEnabled,
    personalInstructions: DEFAULT_PREFERENCES.personalInstructions,
  }
}

/** The person's settings; the defaults when they never changed one. */
export async function readPreferences(userId: string, executor: Pick<typeof db, 'select'> = db): Promise<Preferences> {
  // The archive preference belongs to the account. Only directory reads inherit a workspace default.
  const [settings] = await executor.select({ preferences: userPreferences, proactive: attentionSettings.enabled, days: personalSettingValues.integerValue })
    .from(sql`(values (${userId}::text)) as preference_owner("userId")`)
    .leftJoin(userPreferences, sql`${userPreferences.userId} = preference_owner."userId"`)
    .leftJoin(attentionSettings, sql`${attentionSettings.userId} = preference_owner."userId"`)
    .leftJoin(personalSettingValues, sql`${personalSettingValues.userId} = preference_owner."userId"
      AND ${personalSettingValues.workspaceId} IS NULL AND ${personalSettingValues.key} = 'archiveIdleAfterDays'`)
  const row = settings?.preferences
  const archiveIdleAfterDays = settings?.days ?? DEFAULT_PREFERENCES.archiveIdleAfterDays
  const proactive = settings?.proactive ?? true
  if (!row) return { ...DEFAULT_PREFERENCES, archiveIdleAfterDays, proactive }
  const { userId: _user, updatedAt: _at, suggestionSources: _sources, ...stored } = row
  return { ...stored, archiveIdleAfterDays, dailySuggestions: stored.dailySuggestions && stored.memoryEnabled, proactive }
}

/**
 * Saves a patch and returns all settings. 每日建议 needs 记忆: turning 记忆 off
 * turns it off too, and turning it on while 记忆 is off is refused with
 * dailySuggestionsNeedMemory.
 */
export async function savePreferences(userId: string, patch: PreferencesPatch): Promise<Preferences> {
  return db.transaction(async tx => {
    // An owner exists even before their first preference row. Serialize read/merge/write
    // for that owner so simultaneous patches cannot replace each other's fields.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update')
    const { proactive, ...rest } = patch
    const current = await readPreferences(userId, tx)
    const memoryEnabled = rest.memoryEnabled ?? current.memoryEnabled
    if (rest.dailySuggestions && !memoryEnabled) throw new ActionFailureError('dailySuggestionsNeedMemory')
    if (proactive !== undefined) await setAttentionEnabled(userId, proactive, tx)
    const { proactive: _proactive, archiveIdleAfterDays: _days, ...merged } = { ...current, ...rest }
    const stored = { ...merged, dailySuggestions: merged.dailySuggestions && memoryEnabled }
    await tx.insert(userPreferences).values({ userId, ...stored, updatedAt: new Date() })
      .onConflictDoUpdate({ target: userPreferences.userId, set: { ...stored, updatedAt: new Date() } })
    if (rest.archiveIdleAfterDays !== undefined) {
      await writePersonalSetting(tx, userId, null, 'archiveIdleAfterDays', rest.archiveIdleAfterDays)
    }
    if (rest.archiveIdleAfterDays !== undefined && current.archiveIdleAfterDays !== rest.archiveIdleAfterDays) {
      await (await import('./live/lists')).archivePreferenceChanged(tx, userId)
    }
    return readPreferences(userId, tx)
  })
}

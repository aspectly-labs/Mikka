'use server'

import { ActionFailureError, runAction } from '@/lib/action-error'
import type { ActionResult } from '@/lib/action-result'
import { requireUser } from '@/lib/acting-user'
import { parsePreferencesPatch, readPreferences, savePreferences, type Preferences } from '@/lib/preferences'
import { recordTimeZone } from '@/lib/suggestions/store'
import { isIanaTimeZone, readTimeZoneSetting, writeTimeZoneSetting, type TimeZoneSetting } from '@/lib/suggestions/time-zone'

// Settings: 偏好设置, 通知 and 记忆与建议 (docs/settings-backend/prefs.md).
// Every action reads the signed-in person from the session; none takes a user id.

const currentUserId = async () => (await requireUser()).id

/** The notification, 偏好 and 记忆 settings the web Settings page shows (D16). */
export async function getPreferences(): Promise<Preferences> {
  return readPreferences(await currentUserId())
}

/**
 * Saves any of the settings and returns all of them. validationGeneric for a
 * malformed patch, personalInstructionsTooLong past 2000 characters,
 * dailySuggestionsNeedMemory when 每日建议 is turned on while 记忆 is off.
 */
export async function updatePreferences(patch: unknown): Promise<ActionResult<Preferences>> {
  return runAction(async () => {
    const userId = await currentUserId()
    return savePreferences(userId, parsePreferencesPatch(patch))
  })
}

/** 时区: the zone in force, whether the person picked it, and what the browser or IP last reported. */
export async function getTimeZoneSetting(): Promise<ActionResult<TimeZoneSetting>> {
  return runAction(async () => readTimeZoneSetting(await currentUserId()))
}

/** Sync the browser's zone on sign-in or a zone change, preserving any manual choice. */
export async function reportTimeZone(timeZone: string): Promise<ActionResult<TimeZoneSetting>> {
  return runAction(async () => {
    const userId = await currentUserId()
    if (!await recordTimeZone(userId, timeZone)) throw new ActionFailureError('timeZoneInvalid')
    return readTimeZoneSetting(userId)
  })
}

/** Picks an IANA zone, or 'auto' to follow the browser again. timeZoneInvalid for anything else. */
export async function setTimeZone(timeZone: unknown): Promise<ActionResult<TimeZoneSetting>> {
  return runAction(async () => {
    const userId = await currentUserId()
    if (timeZone !== 'auto' && !isIanaTimeZone(timeZone)) throw new ActionFailureError('timeZoneInvalid')
    return writeTimeZoneSetting(userId, timeZone)
  })
}

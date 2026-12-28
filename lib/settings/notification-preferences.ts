import 'server-only'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '@/lib/db'
import { userPreferences } from '@/lib/db/schema'
import { DEFAULT_DND_SCHEDULE } from '@/lib/push-allowed'
import { readTimeZoneSetting } from '@/lib/suggestions/time-zone'
import { SETTINGS_REGISTRY } from './registry'
import { personalSettingValues } from './schema'

/** Desktop uses the person's account settings across all workspaces. */
export async function readDesktopNotificationRuntime(userId: string) {
  const rows = await db.select({
    key: personalSettingValues.key,
    booleanValue: personalSettingValues.booleanValue,
    textValue: personalSettingValues.textValue,
    textArrayValue: personalSettingValues.textArrayValue,
  }).from(personalSettingValues).where(and(
    eq(personalSettingValues.userId, userId),
    isNull(personalSettingValues.workspaceId),
    inArray(personalSettingValues.key, [
      'dndEnabled', 'dndStart', 'dndEnd', 'dndDays', 'notifyDesktopDecide', 'notifyDesktopFinished',
    ]),
  ))
  const byKey = new Map(rows.map(row => [row.key, row]))
  const { timeZone } = await readTimeZoneSetting(userId)
  let decide = byKey.get('notifyDesktopDecide')?.booleanValue
  if (decide == null) {
    const [legacy] = await db.select({ pushDecide: userPreferences.pushDecide }).from(userPreferences).where(eq(userPreferences.userId, userId)).limit(1)
    decide = legacy?.pushDecide ?? true
  }
  return {
    dnd: {
      enabled: byKey.get('dndEnabled')?.booleanValue ?? DEFAULT_DND_SCHEDULE.enabled,
      start: SETTINGS_REGISTRY.dndStart.guard.safeParse(byKey.get('dndStart')?.textValue).data ?? DEFAULT_DND_SCHEDULE.start,
      end: SETTINGS_REGISTRY.dndEnd.guard.safeParse(byKey.get('dndEnd')?.textValue).data ?? DEFAULT_DND_SCHEDULE.end,
      days: SETTINGS_REGISTRY.dndDays.guard.safeParse(byKey.get('dndDays')?.textArrayValue).data ?? DEFAULT_DND_SCHEDULE.days,
    },
    timeZone,
    decide,
    finished: byKey.get('notifyDesktopFinished')?.booleanValue,
  }
}

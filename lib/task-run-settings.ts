import type { Pool } from 'pg'
import { parseRunSettings, type TaskRunSettings } from './task-run-settings-schema'

export type { TaskRunSettings } from './task-run-settings-schema'

/** The run settings of an authenticated request event of this person, or none. */
export async function requestedRunSettings(executor: Pick<Pool, 'query'>, userId: string, eventId: string | undefined | null): Promise<TaskRunSettings> {
  if (!eventId) return {}
  const { rows: [row] } = await executor.query<{ run: unknown }>(`SELECT COALESCE(payload->'taskCommand'->'run', payload->'threadRunSettings') AS run FROM coordinator_events
    WHERE id=$1 AND "userId"=$2 AND kind='user_message'`, [eventId, userId])
  return storedRunSettings(row?.run, eventId)
}

/** Settings read back from a stored request: a field that does not fit is dropped alone, and logged by name. */
export function storedRunSettings(raw: unknown, eventId?: string | null): TaskRunSettings {
  const { settings, dropped } = parseRunSettings(raw)
  if (dropped.length) console.warn('task_run_settings_dropped', { fields: dropped, ...(eventId ? { eventId } : {}) })
  return settings
}

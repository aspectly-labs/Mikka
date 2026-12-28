export const DND_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
type DndDay = (typeof DND_DAYS)[number]
export const DND_TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/
export const NOTIFICATION_SOUNDS = ['default', 'subtle', 'chime', 'none'] as const

export interface DndSchedule {
  enabled: boolean
  start: string
  end: string
  days: readonly DndDay[]
}

export const DEFAULT_DND_SCHEDULE: DndSchedule = {
  enabled: false,
  start: '22:00',
  end: '08:00',
  days: DND_DAYS,
}

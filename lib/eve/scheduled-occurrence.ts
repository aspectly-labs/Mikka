import { z } from 'zod'

export const scheduledOccurrence = z.object({ id: z.uuid(), lease: z.uuid() }).strict()
export type ScheduledOccurrence = z.infer<typeof scheduledOccurrence>
export const SCHEDULE_CLOCK_AUTH = 'mikka-schedule-clock'

import { z } from 'zod'

import { deviceForemanJob, foremanResultSchema, foremanStreamChunkSchema } from './eve-foreman'

export const FOREMAN_REFERENCES_HEADER = 'x-mikka-foreman-references'
export const FOREMAN_AUTOMATION_HEADER = 'x-mikka-foreman-automation'

export const deviceForemanModel = z.string().regex(/^[\w][\w.:/-]{0,127}$/)
export const deviceForemanOwner = z.string().min(1).max(256)

/** The current assignment is part of the signed-in device's commands snapshot. */
export const deviceForemanCommand = deviceForemanJob.extend({ ownerId: deviceForemanOwner, model: deviceForemanModel })
export type DeviceForemanCommand = z.infer<typeof deviceForemanCommand>
export const deviceForemanRequest = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('configure'), model: deviceForemanModel.nullable(), models: z.array(deviceForemanModel).min(1).max(128).optional(),
  }).refine(value => !value.models || (value.model !== null && value.models.includes(value.model) && new Set(value.models).size === value.models.length)),
  z.strictObject({
    action: z.literal('stream'), attemptId: z.uuid(), chunks: z.array(foremanStreamChunkSchema).min(1).max(64),
  }),
  z.strictObject({ action: z.literal('finish'), attemptId: z.uuid(), result: foremanResultSchema }),
])
export const deviceForemanResponses = {
  configure: z.strictObject({ configured: z.boolean() }),
  stream: z.strictObject({ accepted: z.boolean() }),
  finish: z.strictObject({ accepted: z.boolean() }),
}
export type DeviceForemanRequest = z.infer<typeof deviceForemanRequest>
export type DeviceForemanResponse<A extends DeviceForemanRequest['action']> = z.infer<typeof deviceForemanResponses[A]>

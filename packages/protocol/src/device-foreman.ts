import { z } from 'zod'

import { deviceForemanJob, foremanResultSchema } from './eve-foreman'

export const deviceForemanModel = z.string().regex(/^[\w][\w.:/-]{0,127}$/)
export const deviceForemanOwner = z.string().min(1).max(256)

const lease = { attemptId: z.uuid(), leaseId: z.uuid() }
export const deviceForemanRequest = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('configure'), model: deviceForemanModel.nullable(), models: z.array(deviceForemanModel).min(1).max(128).optional(),
  }).refine(value => !value.models || (value.model !== null && value.models.includes(value.model) && new Set(value.models).size === value.models.length)),
  z.strictObject({ action: z.literal('next') }),
  z.strictObject({ action: z.literal('check'), ...lease }),
  z.strictObject({ action: z.literal('finish'), ...lease, result: foremanResultSchema }),
])
export const deviceForemanResponses = {
  configure: z.strictObject({ configured: z.boolean() }),
  next: z.strictObject({ job: deviceForemanJob.extend({ ownerId: deviceForemanOwner, model: deviceForemanModel, leaseId: z.uuid() }).nullable() }),
  check: z.strictObject({ active: z.boolean() }),
  finish: z.strictObject({ accepted: z.boolean() }),
}
export type DeviceForemanRequest = z.infer<typeof deviceForemanRequest>
export type DeviceForemanResponse<A extends DeviceForemanRequest['action']> = z.infer<typeof deviceForemanResponses[A]>

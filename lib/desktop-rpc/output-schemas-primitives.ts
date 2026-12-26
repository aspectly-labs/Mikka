import { z } from 'zod'
import { MACHINE_SIZES, type MachineSize } from '@/lib/cloud-computer/machine-pricing'

export const object = z.strictObject
export const uuid = z.uuid()
export const count = z.number().int().nonnegative()
export const isoDateTime = z.iso.datetime()
export const machineSize = z.enum(Object.keys(MACHINE_SIZES) as [MachineSize, ...MachineSize[]])

const secretHttpRule = object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']),
  path: z.string().min(1).max(2048),
  match: z.enum(['exact', 'prefix']),
})
const secretHttpPolicyOutput = object({
  origin: z.string().max(2048),
  header: z.enum(['authorization', 'x-api-key', 'api-key', 'x-goog-api-key']),
  prefix: z.string().max(64),
  rules: z.array(secretHttpRule).min(1).max(32),
})
export const secretDeliveryOutput = z.union([
  object({ mode: z.literal('protected'), http: secretHttpPolicyOutput.optional() }),
  object({ mode: z.literal('direct'), exposeToAgent: z.literal(true), approvedBy: z.string().min(1).max(256), approvedAt: isoDateTime }),
])

import { z } from 'zod'
import { FactoryError, type FactoryStage } from '../../factory/contract'

/** #3082: Eve Software Factory adapter contract for `cloud.eve_factory`. */
export const EVE_FACTORY_CONTRACT_VERSION = 1 as const
export const EVE_FACTORY_EXECUTOR = 'eve_factory' as const
export const EVE_FACTORY_MAX_SESSION_OPENS = 3 as const
export const EVE_FACTORY_DISPATCH_ROLES = ['analyst', 'implementer', 'reviewer'] as const
export type EveFactoryDispatchRole = (typeof EVE_FACTORY_DISPATCH_ROLES)[number]

const EVE_FACTORY_ROLES = ['classifier', ...EVE_FACTORY_DISPATCH_ROLES] as const
type EveFactoryRole = (typeof EVE_FACTORY_ROLES)[number]

const STAGE_ROLES: Partial<Record<FactoryStage, EveFactoryRole>> = {
  clarify: 'classifier', spec: 'analyst', execute: 'implementer', review: 'reviewer',
}
export function eveFactoryRoleForStage(stage: FactoryStage): EveFactoryRole | null {
  return STAGE_ROLES[stage] ?? null
}

type EveFactoryRefusal =
  | 'eveFactoryProviderUnavailable' | 'eveFactoryReviewerUnavailable' | 'eveFactoryRouteMismatch'
  | 'eveFactoryRoleBudgetExceeded' | 'eveFactorySessionUnavailable' | 'eveFactoryComputeUnavailable'

export function eveFactoryRefusal(code: EveFactoryRefusal): never {
  throw new FactoryError(code)
}

export const eveFactoryPlanSchema = z.strictObject({
  version: z.literal(EVE_FACTORY_CONTRACT_VERSION),
  role: z.enum(EVE_FACTORY_ROLES),
  provider: z.string().min(1).max(128),
  model: z.string().min(1).max(500),
  effort: z.string().min(1).max(64).nullable(),
  sessionOpens: z.number().int().min(0).max(EVE_FACTORY_MAX_SESSION_OPENS).default(0),
  sessionId: z.string().min(1).max(1000).nullable(),
  deliveryId: z.string().min(1).max(1000).nullable(),
  capabilityLimitations: z.array(z.string().min(1).max(200)).max(20).default([]),
  releasedWhileWaiting: z.literal(true),
  workerId: z.string().trim().min(1).max(64).optional(),
  conversationMode: z.enum(['isolated', 'persistent']).default('isolated'),
  result: z.record(z.string(), z.unknown()).optional(),
}).superRefine((value, ctx) => {
  if (value.role === 'reviewer' && value.conversationMode !== 'isolated') {
    ctx.addIssue({
      code: 'custom',
      path: ['conversationMode'],
      message: 'Reviewer Eve Factory plans must remain isolated',
    })
  }
})
export type EveFactoryPlan = z.infer<typeof eveFactoryPlanSchema>

const eveFactoryRouteSchema = z.strictObject({
  version: z.literal(1),
  routeId: z.literal('cloud.eve_factory'),
  place: z.literal('cloud'),
  executor: z.literal('eve_factory'),
  harness: z.null(),
  provider: z.string().min(1).max(128),
  declared: z.literal(true),
})
type EveFactoryRoute = z.infer<typeof eveFactoryRouteSchema>

export function eveFactoryRouteReceipt(provider: string): EveFactoryRoute {
  return { version: 1, routeId: 'cloud.eve_factory', place: 'cloud', executor: 'eve_factory', harness: null, provider, declared: true }
}

const readRecordField = <T>(output: unknown, key: string, schema: z.ZodType<T>): T | null => {
  if (!output || typeof output !== 'object') return null
  const parsed = schema.safeParse((output as Record<string, unknown>)[key])
  return parsed.success ? parsed.data : null
}

export const readEveFactoryRoute = (output: unknown) => readRecordField(output, 'executionRoute', eveFactoryRouteSchema)
export const readEveFactoryPlan = (output: unknown) => readRecordField(output, 'eveFactory', eveFactoryPlanSchema)

export function isEveFactoryDefinition(definition: unknown): boolean {
  return Boolean(definition && typeof definition === 'object'
    && (definition as Record<string, unknown>).executor === 'eve_factory'
    && typeof (definition as Record<string, unknown>).provider === 'string')
}

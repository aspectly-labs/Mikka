import { z } from 'zod'
import type { AuthResult } from 'eve/channels/auth'
import type { DeliveryObservation } from 'eve/events'
import { scopeAuth, type EveScope } from './scope'

const binding = z.object({
  goalId: z.uuid(),
  generation: z.number().int().positive(),
})
const authority = z.discriminatedUnion('kind', [
  binding.extend({ kind: z.literal('start'), operationId: z.uuid(), sourceEventId: z.uuid() }).strict(),
  binding.extend({ kind: z.literal('resume'), operationId: z.uuid() }).strict(),
  binding.extend({ kind: z.literal('continue'), afterTurnId: z.string().min(1) }).strict(),
])
export type EveGoalAuthority = z.infer<typeof authority>

const issuerPrefix = 'urn:mikka:bot:goal:'
const startingIssuer = z.tuple([z.uuid(), z.coerce.number().int().positive(), z.enum(['start', 'resume']), z.uuid()])

function goalIssuer(value: EveGoalAuthority) {
  const origin = value.kind === 'continue' ? value.afterTurnId : value.operationId
  return `${issuerPrefix}${value.goalId}:${value.generation}:${value.kind}:${origin}`
}

export function eveGoalAuth(scope: EveScope, value: EveGoalAuthority): AuthResult {
  const auth = scopeAuth(scope)
  return {
    ...auth,
    issuer: goalIssuer(value),
    attributes: {
      ...auth.attributes,
      goal: JSON.stringify(value),
      ...(value.kind === 'start' ? { sourceEventId: value.sourceEventId } : {}),
    },
  }
}

export function readEveGoalAuthority(auth: AuthResult | null | undefined): EveGoalAuthority | null {
  if (!auth?.issuer?.startsWith(issuerPrefix)) return null
  const encoded = auth.attributes.goal
  if (typeof encoded !== 'string') throw new Error('notFound')
  const result = authority.safeParse(JSON.parse(encoded))
  if (!result.success || auth.issuer !== goalIssuer(result.data)) throw new Error('notFound')
  const expectedSource = result.data.kind === 'start' ? result.data.sourceEventId : undefined
  if (auth.attributes.sourceEventId !== expectedSource) throw new Error('notFound')
  return result.data
}

export function readEveGoalStartingIssuer(issuer: string | undefined) {
  if (!issuer?.startsWith(issuerPrefix)) return null
  const parsed = startingIssuer.safeParse(issuer.slice(issuerPrefix.length).split(':'))
  if (!parsed.success) return null
  const [goalId, generation, kind, operationId] = parsed.data
  return { goalId, generation, kind, operationId }
}

export function matchesEveGoalDelivery(
  scope: EveScope,
  value: EveGoalAuthority,
  delivery: DeliveryObservation | undefined,
  turn: { turnId: string; follows: string | null },
) {
  if (scope.surface !== 'web' || delivery?.status !== 'consumed' || delivery.turnId !== turn.turnId ||
    delivery.principal?.id !== scope.ownerId || delivery.principal.type !== 'user' ||
    delivery.principal.issuer !== goalIssuer(value)) return false
  const hook = delivery.source && 'hook' in delivery.source ? delivery.source.hook : undefined
  if (value.kind === 'continue') return hook === 'product' && turn.follows === value.afterTurnId
  return !hook
}

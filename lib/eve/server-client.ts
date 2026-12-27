import 'server-only'
import { Client } from 'eve/client'
import { internalEveHeaders } from './auth'
import { assertEveScope, type EveScope } from './scope'
import { resolveEveServerEndpoint } from '../env/hosts'
import { requestBudgetSignal } from '../request-budget'
import type { EveEventDelivery } from './submission'

export function eveInternalOrigin() {
  return resolveEveServerEndpoint()
}
/** One authenticated upstream protocol for web, native clients and host events. */
export function eveClient(scope: EveScope) {
  const base = new URL(eveInternalOrigin())
  base.searchParams.set('botId', scope.botId)
  return new Client({ baseUrl: base.toString(), headers: () => internalEveHeaders(scope) })
}

export type EveEventDeliveryBudget = {
  /** Caller cancellation, already owned by the wake/replay path. */
  signal?: AbortSignal
  /** Absolute `Date.now()` deadline shared by the whole recovery sweep. */
  deadline?: number
}

export async function sendEveEvent(scope: EveScope, eventId: string, budget: EveEventDeliveryBudget = {}) {
  await assertEveScope(scope)
  // Scope validation may itself consume part of the sweep. Only then size the
  // transport budget from what remains; one signal covers connection, response
  // headers and the JSON body read.
  const signal = typeof budget.deadline === 'number' && Number.isFinite(budget.deadline)
    ? requestBudgetSignal({ deadline: budget.deadline, signal: budget.signal }, 2_147_483_647)
    : budget.signal
  const target = new URL(eveInternalOrigin())
  target.pathname = target.pathname.replace(/\/$/, '') + '/eve/v1/mikka/events'
  const response = await fetch(target, {
    method: 'POST', headers: { ...internalEveHeaders(scope), 'content-type': 'application/json' },
    body: JSON.stringify({ eventId }), signal,
  })
  if (!response.ok) throw new Error('coordinatorUnavailable')
  return await response.json() as EveEventDelivery
}

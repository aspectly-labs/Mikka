import { AsyncLocalStorage } from 'node:async_hooks'

// Node consumers only. Nitro and the World adapter may load separate bundles inside the same Node
// process. Both must see the authorized session during the native hook resume.
const key = Symbol.for('mikka.eve.session-control-delivery')
const scope = globalThis[key] ??= new AsyncLocalStorage()

export function deliverAuthorizedSessionControl(sessionId, deliver) {
  return scope.run(sessionId, deliver)
}

const CONTROL_ROUTE_PATHS = new Set([
  '/eve/v1/session/:sessionId/cancel',
  '/eve/v1/session/:sessionId/end',
  '/eve/v1/session/:sessionId/compact',
  '/eve/v1/session/:sessionId/clear',
])

export function withSessionControlDelivery(route, sessionId, deliver) {
  if (route.method === 'POST' && CONTROL_ROUTE_PATHS.has(route.path)) {
    return deliverAuthorizedSessionControl(sessionId, deliver)
  }
  return deliver()
}

export function isSessionControlWake(message) {
  const sessionId = scope.getStore()
  return typeof sessionId === 'string' && message?.runId === sessionId && !!message.hookResumeTiming
}

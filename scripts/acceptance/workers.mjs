import { isDeepStrictEqual } from 'node:util'

export const workerPath = (workspaceId, workerId = '') =>
  '/api/factory/workers' + (workerId ? '/' + encodeURIComponent(workerId) : '') + '?workspaceId=' + encodeURIComponent(workspaceId)

/** The caller has already selected the owner's exact subscription. These
 * fixtures request low effort only on models that take an effort setting. */
export function subscriptionRouting(candidate, { deviceId, agentId } = {}) {
  const { harness, model, source, capabilities } = candidate
  return {
    ...(deviceId || agentId ? { place: 'device', deviceId, agentId } : { place: 'cloud' }),
    harness, model, source, provider: null, effort: capabilities?.efforts?.length ? 'low' : null,
  }
}

export function matchesWorker(worker, routing) {
  return worker?.kind === 'custom' && worker.capabilityRole === 'implementer' && worker.enabled === true && !worker.archivedAt
    && worker.routing?.source?.kind === 'subscription' && isDeepStrictEqual(worker.routing, routing)
}

/** The Blueprint owns the independent review stage. Never write its settings
 * or let another custom Worker stand in for it during a paid acceptance. */
export function cloudReviewer(workers, expected) {
  const reviewer = workers.find(worker => worker.id === 'reviewer')
  if (reviewer?.kind === 'builtin' && reviewer.capabilityRole === 'reviewer' && reviewer.enabled === true && !reviewer.archivedAt
    && reviewer.routing?.place === 'cloud' && reviewer.routing.source?.kind === 'subscription'
    && (!expected || (reviewer.routing.harness === expected.harness && reviewer.routing.model === expected.model
      && reviewer.routing.source.connectionId === expected.source.connectionId))) return reviewer
}

/** The configured review Worker uses the built-in content receipt. */
export function matchesRunProfile(receipt, worker, stage) {
  if (stage === 'review') return receipt?.profileId === 'default' && receipt.source === 'default' && receipt.version === 1
    && /^[a-f0-9]{64}$/.test(receipt.digest ?? '')
  return stage === 'execute' && receipt?.profileId === worker.id && receipt.source === 'explicit'
    && receipt.version === worker.version && receipt.digest === worker.digest
}

/** Owner model-order, source and run-evidence checks shared by the smoke-owner
 * acceptance drivers (project-decisions.mjs, production-readiness.mjs). They read
 * only what a caller passes in and send nothing themselves. */

export const SUBSCRIPTION_CASES = Object.freeze([
  Object.freeze({ id: 'claude', harness: 'claude_code', provider: 'claude' }),
  Object.freeze({ id: 'codex', harness: 'codex', provider: 'codex' }),
])
export const modelId = value => typeof value === 'string' && value.length <= 128 && value.trim().length > 0

/** Keep the account's reported order. A run receipt names a binding, so a
 * second eligible subscription account would make attribution ambiguous. */
export function ownSubscription(order, harness, ownerId, namedAgent = false) {
  const choices = order.candidates?.filter(item => item.harness === harness && modelId(item.model)
    && item.source?.kind === 'subscription' && uuid(item.source.connectionId)) ?? []
  const preferred = namedAgent && order.entries?.find(entry => entry.harness === harness)
  const candidate = namedAgent ? choices.find(item => entryKey(item) === entryKey(preferred)) : choices[0]
  if (!candidate) return { failure: 'missing' }
  if (choices.some(item => item.source.connectionId !== candidate.source.connectionId)) return { failure: 'ambiguous' }
  if (candidate.credentialOwnerId !== ownerId) return { failure: 'owner_mismatch' }
  return { candidate }
}

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
export const runStatuses = new Set(['queued', 'preparing', 'running', 'waiting_input', 'paused', 'finishing', 'succeeded', 'failed', 'stopped', 'cancelled'])
const codes = new Set(['response_invalid', 'workspace_busy', 'source_missing', 'source_ambiguous', 'source_blocked',
  'cloud_unavailable', 'order_restore_unavailable', 'run_scope', 'run_model', 'run_credential', 'run_identity', 'checks_missing'])
/** Carries a closed code and a status; callers project it into their own reports. */
export class AcceptanceError extends Error {
  constructor(code, status = 'blocked', detail = {}) {
    super(codes.has(code) ? code : 'acceptance_failed')
    this.status = ['blocked', 'failed'].includes(status) ? status : 'failed'
    this.detail = detail
  }
}
const check = (condition, code, status = 'blocked') => { if (!condition) throw new AcceptanceError(code, status) }

export const sourceId = entry => entry?.source?.kind === 'api_key' ? entry.source.keyId : entry?.source?.connectionId
export const entryKey = entry => JSON.stringify([entry?.harness, entry?.model, entry?.source?.kind, sourceId(entry)])
export function subscriptionOptions(menu, provider, candidate) {
  return (menu.groups ?? []).filter(group => group.kind === 'subscription' && group.provider === provider && group.owner === undefined)
    .flatMap(group => group.options ?? [])
    .filter(option => option.provider === provider && !option.unavailable && modelId(option.modelId) && uuid(option.id)
      && option.route?.source === 'subscription' && uuid(option.route.connectionId)
      && (!candidate || option.modelId === candidate.model && option.route.connectionId === candidate.source?.connectionId))
}

export function orderFingerprint(order) {
  return JSON.stringify({ location: order.location, customized: order.customized, preferredHarness: order.preferredHarness,
    entries: order.entries.map(entry => ({ id: entry.id, harness: entry.harness, model: entry.model, source: entry.source })) })
}

/** Factory checks select from the order again, without the producer's explicit
 * model. The entire temporary order contains only this case's own sources. */
export function caseOrderPlan(order, wanted, ownerId) {
  check(wanted.length > 0 && wanted.length <= 2 && wanted.every(entry => entry.credentialOwnerId === ownerId
    && (entry.source?.kind === 'api_key' ? entry.harness === 'claude_code' && entry.model === 'deepseek-flash'
      : entry.source?.kind === 'subscription' && SUBSCRIPTION_CASES.some(item => item.harness === entry.harness) && modelId(entry.model))
    && order.candidates.some(candidate => entryKey(candidate) === entryKey(entry)
      && candidate.credentialOwnerId === ownerId)), 'run_identity')
  const already = JSON.stringify(order.entries.map(entryKey)) === JSON.stringify(wanted.map(entryKey))
  if (!already) check(order.customized === true && Array.isArray(order.candidates)
    && order.entries.every(entry => order.candidates.some(candidate => entryKey(candidate) === entryKey(entry))), 'order_restore_unavailable')
  return { already, wanted }
}

export function ownedSource(item, { order, keys, connections, ownerId }) {
  check(Array.isArray(order?.candidates) && Array.isArray(item.kind === 'api_key' ? keys?.keys : connections?.connections), 'response_invalid')
  const own = item.kind === 'api_key'
    ? keys.keys.filter(key => key.provider === item.provider).map(key => key.id)
    : connections.connections.filter(connection => connection.provider === item.provider && connection.state === 'connected' && !connection.paused).map(connection => connection.id)
  const choices = order.candidates.filter(entry => entry.harness === item.harness && modelId(entry.model)
    && (item.kind === 'subscription' && item.model === undefined || entry.model === item.model)
    && entry.source?.kind === item.kind && uuid(sourceId(entry)) && own.includes(sourceId(entry)) && entry.credentialOwnerId === ownerId)
  check(choices.length > 0, 'source_missing')
  // The public native receipt exposes its binding, not its connection id.
  // One eligible own account avoids claiming an unproved connection switch.
  check(new Set(choices.map(sourceId)).size === 1, 'source_ambiguous')
  const choice = choices[0]
  const row = order.entries.find(entry => entryKey(entry) === entryKey(choice))
  if (row?.block && (item.model !== undefined && item.kind === 'subscription' || row.block.reason !== 'checking')) throw new AcceptanceError('source_blocked', 'blocked', { block: row.block.reason })
  check(order.location === 'cloud' && order.cloudReady === true, 'cloud_unavailable')
  if (row && order.cloudModels?.[row.id] !== 'ready') throw new AcceptanceError('cloud_unavailable')
  return choice
}

export function ownRunIdentity(identity, { ownerId, botId, workspaceId }) {
  return identity?.version === 1 && identity.requester === ownerId && identity.executionPrincipal === ownerId
    && identity.outputOwner === ownerId && identity.botId === botId && identity.botOwner === ownerId
    && identity.workspaceId === workspaceId && identity.personalResourcePolicy === 'requester_only'
}

export function assertRunEvidence(found, { ownerId, workspaceId, botId, issueId, model, harness, kind, keyId }) {
  const run = found?.run, identity = run?.executionIdentity
  check(uuid(run?.id) && run.botId === botId && run.issueId === issueId && runStatuses.has(run.status), 'run_scope', 'failed')
  check(modelId(model) && run.model === model && run.harness === harness, 'run_model', 'failed')
  check(run.credentialType === kind && (kind === 'api_key' ? !run.subscriptionRoute
    : run.subscriptionRoute === (harness === 'codex' ? 'codex_cli' : 'claude_code_cli')), 'run_credential', 'failed')
  check(ownRunIdentity(identity, { ownerId, botId, workspaceId }), 'run_identity', 'failed')
  const payer = identity.billingAccount?.model, runtime = identity.billingAccount?.runtime
  const resource = identity.resourceBindings?.find(item => item.kind === kind && item.id === payer?.resourceId)
  check(payer?.kind === kind && payer.ownerId === ownerId && resource?.ownerId === ownerId && resource.access === 'owner'
    && (kind !== 'api_key' || payer.resourceId === keyId)
    && runtime?.kind === 'e2b' && runtime.ownerId === ownerId, 'run_identity', 'failed')
  return { runId: run.id, status: run.status, harness: run.harness, model: run.model, credentialType: run.credentialType,
    subscriptionRoute: run.subscriptionRoute ?? null, ownModelAccount: true, ownRuntimeAccount: true, workspaceMatched: true }
}

/** A passed Factory check alone does not prove which account/model did it. */
export async function verifyCheckRuns(checks, scope, read) {
  check(checks.length === 2 && new Set(checks.map(attempt => attempt.stage)).size === 2
    && new Set(checks.map(attempt => attempt.runId)).size === 2, 'checks_missing', 'failed')
  const result = []
  for (const attempt of checks) {
    check(['review', 'verify'].includes(attempt.stage) && uuid(attempt.runId), 'checks_missing', 'failed')
    const found = await read(attempt.runId)
    const proof = assertRunEvidence(found, scope)
    check(proof.runId === attempt.runId && proof.status === 'succeeded', 'checks_missing', 'failed')
    result.push({ stage: attempt.stage, ...proof, runStatus: proof.status, status: 'passed' })
  }
  return result
}

const providerCodes = '(payment_required|insufficient_balance|insufficient_quota|billing_hard_limit|billing_error|authentication_failed|invalid_api_key|rate_limit|overloaded|server_error|timeout|connection_error)'
const providerError = new RegExp(`^Model provider failed \\((balance|auth|unavailable)(?:: ${providerCodes})?(?:; HTTP ([1-5][0-9]{2}))?\\)$`)
export function providerReceipt(detail) {
  for (const entry of (detail?.chunks ?? []).toReversed()) {
    const chunk = entry?.chunk
    if (chunk?.type !== 'data-run-state' || chunk.data?.state !== 'failed') continue
    if (chunk.data.stopReason === 'quota_exhausted') return { kind: 'quota' }
    if (chunk.data.stopReason !== 'provider_failure') continue
    const match = typeof chunk.data.error === 'string' && providerError.exec(chunk.data.error)
    if (match) return { kind: match[1], ...(match[2] ? { code: match[2] } : {}), ...(match[3] ? { status: Number(match[3]) } : {}) }
  }
  return null
}

/** The workspace read counts every unfinished Bot run, including other owners
 * and old queued or paused runs, without pagination. */
export function assertWorkspaceBotsIdle(state) {
  check(Array.isArray(state?.bots) && state.bots.every(bot => bot && ['idle', 'running'].includes(bot.status)
    && Number.isSafeInteger(bot.runningThreads) && bot.runningThreads >= 0), 'response_invalid')
  check(state.bots.every(bot => bot.status === 'idle' && bot.runningThreads === 0), 'workspace_busy')
}

/** Standalone runs have no Bot. Reject an incomplete owner snapshot before a
 * model-order write, including a full page at the pollThreads limit. */
export function assertOwnerThreadsIdle(page, { ownerId, workspaceId }) {
  const version = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
  check(ownerId && uuid(workspaceId) && page?.live?.ownerId === ownerId && page.live.workspaceId === workspaceId
    && Array.isArray(page.items) && page.items.length < 200 && version(page.version)
    && page.nextCursor == null && [page.truncated, page.hasMore, page.delta, page.unchanged].every(flag => flag === undefined || flag === false)
    && page.items.every(row => uuid(row?.id) && runStatuses.has(row.status)), 'response_invalid')
  const ids = new Set(page.items.map(row => row.id))
  check(Array.isArray(page.positions) && page.positions.length === page.items.length && ids.size === page.items.length
    && page.positions.every(row => version(row?.version) && ids.delete(row.id)), 'response_invalid')
  check(page.items.every(row => ['succeeded', 'failed', 'stopped', 'cancelled'].includes(row.status)), 'workspace_busy')
}

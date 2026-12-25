import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { providerFailureSchema, type ProviderFailure } from '@mikka/protocol/provider-failure'
import type { agentRuns } from './db/schema'
import type { ExecutionIdentity } from './execution-identity'
import { entryKey, type OrderEntry, type SkippedEntry } from './model-order-plan'
import { credentialStates, orderCandidates, readOrder } from './model-order'
import { bindAgentToConnection, modelUnavailableCard, type ModelDispatch } from './model-dispatch'
import type { ModelRoutingEffort, ModelRoutingSnapshot, ModelSpeedMode } from './model-routing'
import { modelFallbackRecordSchema, type ModelFallbackChoice, type ModelFallbackRecord } from './run-model-fallback-view'
import { defaultAgentCopy } from './agent-copy'
import { profileHarness } from './factory/agent-profile-definition'

export type FallbackRun = typeof agentRuns.$inferSelect
export type FallbackQuery = Pick<Pool | PoolClient, 'query'>
export type FallbackScope = { ownerId: string; workspaceId: string; botId: string | null }
export type FallbackContinuation = { runId: string; previousRunId: string; deviceId: string; cloud: boolean; workspaceId: string }

export type FallbackTarget = {
  agentId: string; deviceId: string; deviceRepoId: string; model: string; entry: OrderEntry
  routing?: ModelRoutingSnapshot; effort?: ModelRoutingEffort; serviceTier?: ModelSpeedMode
  cyberAccessProgram?: import('./model-capabilities').CyberAccessProgram
  subscriptionBindingId?: string; cloud: boolean; botId: string | null; workspaceId: string
}

// JSONB cannot store NUL separators used by the in-memory dispatch key.
export const attemptKey = (entry: OrderEntry) => encodeURIComponent(entryKey(entry))
export const fallbackChoice = (entry: OrderEntry): ModelFallbackChoice => ({ harness: entry.harness, model: entry.model, source: entry.source.kind })

/** A thread keeps one Agent for life (decision 2026-11-17-1800): its Profile's,
 * else its dispatch entry's, else the run's own. A retry never takes the other. */
export const threadHarness = (run: FallbackRun): OrderEntry['harness'] => profileHarness(run.agentDefinition?.agentProfile)
  ?? run.agentDefinition?.modelDispatch?.entry?.harness ?? (run.agentDefinition?.harness === 'codex' ? 'codex' : 'claude_code')

export const fallbackRecord = (run: FallbackRun): ModelFallbackRecord | undefined => {
  const value = modelFallbackRecordSchema.safeParse((run.report as Record<string, unknown> | null)?.modelFallback)
  return value.success ? value.data : undefined
}

export const standingIdentity = (identity: ExecutionIdentity) => ({
  requester: identity.requester, botId: identity.botId, botOwner: identity.botOwner,
  executionPrincipal: identity.executionPrincipal, workspaceId: identity.workspaceId, outputOwner: identity.outputOwner,
  personalResourcePolicy: identity.personalResourcePolicy, mcp: identity.resourceBindings.filter(binding => binding.kind === 'mcp'),
})

export async function readSource(query: FallbackQuery, userId: string, runId: string) {
  return (await query.query<FallbackRun>('SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2', [runId, userId])).rows[0]
}

export async function fallbackScope(query: FallbackQuery, run: FallbackRun): Promise<FallbackScope> {
  const { rows: [scope] } = await query.query<{ workspaceId: string; botId: string | null }>(`SELECT COALESCE(
      $3::text, b."workspaceId"::text, cb."workspaceId"::text) AS "workspaceId",COALESCE(r."botId",cb."botId") AS "botId"
    FROM agent_runs r LEFT JOIN bots b ON b.id=r."botId" LEFT JOIN computer_run_bindings cb ON cb."runId"=r.id AND cb."ownerId"=r."userId"
    WHERE r.id=$1 AND r."userId"=$2`, [run.id, run.userId, run.agentDefinition?.executionIdentity?.workspaceId ?? null])
  return { ownerId: run.userId, workspaceId: scope?.workspaceId ?? await (await import('./execution-settings')).executionWorkspace(run.userId, run.botId), botId: scope?.botId ?? run.botId }
}

export async function attemptedEntries(query: FallbackQuery, run: FallbackRun, entries: OrderEntry[]): Promise<Set<string>> {
  // A bounded recursive chain is owner/task scoped and contains only earlier
  // provider continuations; old tasks cannot exhaust this task's order.
  const { rows } = await query.query<{ report: unknown; entry: OrderEntry | null }>(`WITH RECURSIVE chain AS (
    SELECT r.id,r."retryOf",r.report,r."agentDefinition",0 AS depth FROM agent_runs r WHERE r.id=$1 AND r."userId"=$2
    UNION ALL SELECT p.id,p."retryOf",p.report,p."agentDefinition",c.depth+1 FROM chain c JOIN agent_runs p ON p.id=c."retryOf"
      WHERE p."userId"=$2 AND p."issueId" IS NOT DISTINCT FROM $3::uuid AND p."botId" IS NOT DISTINCT FROM $4::uuid
        AND p."stopReason"='provider_failure' AND c.depth<128)
    SELECT report,"agentDefinition"->'modelDispatch'->'entry' AS entry FROM chain`, [run.id, run.userId, run.issueId, run.botId])
  const attempted = new Set<string>()
  for (const row of rows) {
    const receipt = modelFallbackRecordSchema.safeParse((row.report as Record<string, unknown> | null)?.modelFallback)
    if (receipt.success) for (const key of receipt.data.attempted ?? []) attempted.add(key)
    if (row.entry) attempted.add(attemptKey(row.entry))
  }
  const current = run.agentDefinition?.modelDispatch?.entry
  const index = current ? entries.findIndex(entry => attemptKey(entry) === attemptKey(current)) : -1
  // A run frozen by the retired difficulty routing may have started later in
  // the preference list. Earlier, stronger entries have not been attempted.
  if (!run.agentDefinition?.modelDispatch?.routing)
    for (const entry of entries.slice(0, index + 1)) attempted.add(attemptKey(entry))
  return attempted
}

export function reasonLine(reason: string): string {
  const copy = defaultAgentCopy
  return ({ balance: copy.needsModelBalance, providerUnavailable: copy.needsModelProviderUnavailable,
    keyRefused: copy.needsModelKeyRefused, expired: copy.needsModelKeyRefused, alreadyTried: copy.needsModelAlreadyTried,
    checking: copy.needsModelChecking, noDevice: copy.needsModelNoDevice, cloudNotConfigured: copy.needsModelCloud,
    cloudModelsUnknown: copy.needsModelCloudModelsUnknown, cloudModelNotReported: copy.needsModelCloudModelNotReported,
  } as Record<string, string>)[reason] ?? copy.needsModelUnavailable
}

export async function unavailableRecord(
  pool: Pool,
  scope: FallbackScope,
  run: FallbackRun,
  attempted: Set<string>,
  pendingFallback: (run: FallbackRun, failure: ProviderFailure) => ModelFallbackRecord,
  skipped: SkippedEntry[] = [],
  ownerPinned = false,
): Promise<ModelFallbackRecord> {
  const candidates = await orderCandidates(pool, scope), harness = threadHarness(run)
  // Only this thread's own Agent's list: the other Agent is never offered as a way out.
  const entries = (await readOrder(pool, scope, candidates)).entries.filter(entry => entry.harness === harness)
  const states = await credentialStates(pool, scope, entries, candidates, undefined, { probe: false })
  const receipt = fallbackRecord(run) ?? pendingFallback(run, providerFailureSchema.parse(run.report?.providerFailure))
  const picked = ownerPinned || run.agentDefinition?.modelDispatch?.mode !== 'preference'
  const failure = providerFailureSchema.parse(run.report?.providerFailure)
  // An explicit pick never probes the rest of the order. Its card can explain
  // that model's failure, but cannot claim healthy, untried models have no place.
  const reasons = picked ? [{ choice: receipt.from, reason: failure.kind === 'balance' ? 'balance'
    : failure.kind === 'auth' ? receipt.from.source === 'subscription' ? 'expired' : 'keyRefused' : 'providerUnavailable' }] : entries.map(entry => {
    const state = states.get(entry.id)?.credential
    const reason = state && !state.usable ? state.reason : skipped.find(item => attemptKey(item.entry) === attemptKey(entry))?.block.reason
      ?? (attempted.has(attemptKey(entry)) ? 'alreadyTried' : 'noDevice')
    return { choice: fallbackChoice(entry), reason }
  })
  const card = modelUnavailableCard('unavailable')
  card.description = [picked ? defaultAgentCopy.needsModelPinned : card.description,
    ...reasons.map(item => `${item.choice.harness === 'codex' ? 'Codex' : 'Claude Code'} · ${item.choice.model}：${reasonLine(item.reason)}`)].join('\n')
  return { ...receipt, state: picked ? 'picked' : 'blocked', attempted: [...attempted], card, reasons }
}

export async function prepareFallbackTarget(
  pool: Pool, scope: FallbackScope, source: FallbackRun, origin: { remoteUrl: string | null },
  selected: Exclude<ModelDispatch, { kind: 'none' }>, checkpointUnavailable: boolean,
): Promise<FallbackTarget | undefined> {
  const userId = source.userId
  if (selected.kind === 'device' && origin.remoteUrl) {
    const repo = await (await import('./device-repositories')).ensureDeviceRepository(userId, selected.deviceId, origin.remoteUrl)
    return { ...selected, deviceRepoId: repo.id, cloud: false, botId: scope.botId, workspaceId: scope.workspaceId }
  }
  if (selected.kind !== 'cloud' || checkpointUnavailable) return undefined
  const botId = scope.botId ?? await (await import('./computer/auto-runtime')).ensureCoordinatorBot(pool, { userId, workspaceId: scope.workspaceId })
  const { rows: [runtime] } = await pool.query<{ agentId: string; deviceId: string; repoId: string }>(`SELECT rt."agentId",a."deviceId",rt."repoId" FROM bot_cloud_runtimes rt
    JOIN agents a ON a.id=rt."agentId" AND a."userId"=rt."ownerId"
    WHERE rt."botId"=$1 AND rt."ownerId"=$2 AND rt."workspaceId"=$3 AND rt.harness=$4`, [botId, userId, scope.workspaceId, selected.harness])
  if (!runtime) return undefined
  const binding = selected.entry.source.kind === 'subscription' ? await bindAgentToConnection(pool, scope, runtime.agentId, selected.harness, selected.entry.source.connectionId, selected.model) : undefined
  const ready = await (await import('./computer/dispatch-runtime')).prepareBotCloudTaskRuntime(pool, { userId, workspaceId: scope.workspaceId }, {
    botId, agentId: runtime.agentId, harness: selected.harness, model: selected.model, withoutBot: source.botId === null,
    ...(origin.remoteUrl ? { repo: origin.remoteUrl } : {}), ...(binding ? { subscriptionBindingId: binding } : {}),
    ...(selected.entry.source.kind === 'api_key' ? { apiKeyId: selected.entry.source.keyId } : {}) })
  if (!ready || ready.agentId !== runtime.agentId) return undefined
  // Waking a Bot may replace its cloud device and repository while retaining the Agent id. Use its newly authorized placement.
  const { rows: [current] } = await pool.query<{ deviceId: string; repoId: string }>(`SELECT a."deviceId",rt."repoId" FROM bot_cloud_runtimes rt
    JOIN agents a ON a.id=rt."agentId" AND a."userId"=rt."ownerId"
    JOIN devices d ON d.id=a."deviceId" AND d."ownerId"=rt."ownerId" AND d.kind='cloud' AND d.enabled=true
    JOIN device_repos repo ON repo.id=rt."repoId" AND repo."userId"=rt."ownerId" AND repo."deviceId"=d.id
    WHERE rt."botId"=$1 AND rt."ownerId"=$2 AND rt."workspaceId"=$3 AND rt.harness=$4 AND rt."agentId"=$5`,
  [botId, userId, scope.workspaceId, selected.harness, ready.agentId])
  if (!current) return undefined
  const repoId = origin.remoteUrl ? (await (await import('./device-repositories')).ensureDeviceRepository(userId, current.deviceId, origin.remoteUrl)).id : current.repoId
  return { agentId: ready.agentId, deviceId: current.deviceId, deviceRepoId: repoId, model: selected.model, entry: selected.entry,
    ...(selected.effort ? { effort: selected.effort } : {}), ...(selected.serviceTier ? { serviceTier: selected.serviceTier } : {}),
    ...(selected.cyberAccessProgram ? { cyberAccessProgram: selected.cyberAccessProgram } : {}), ...(binding ? { subscriptionBindingId: binding } : {}),
    cloud: true, botId, workspaceId: scope.workspaceId }
}

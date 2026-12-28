import { createHash } from 'node:crypto'
import 'server-only'
import { pool } from '@/lib/db'
import { WORKSPACE_ID } from '@/lib/device-link'
import { SessionMailbox } from './session-mailbox'
import { nativeMailboxFence, workerMailboxFence, type PersonalNativeScope } from './personal-mailbox-fence'
import { personalMailboxAction } from './personal-mailbox-action'
import { personalWorkerMailboxScopeStatus, personalWorkerMailboxScopeMatches } from './personal-mailbox-capability'
import { mailboxGrantTools } from './personal-mailbox-grant'
import type { WorkerDefinitionSnapshot } from './agent-kit/worker'
import type { MailboxToolName } from '@mikka/protocol/mailbox'
import { MailboxError } from './mailbox-error'
import { agentScope } from './agent-kit/service'
import type { PoolClient } from 'pg'
import { personalMailboxEnabled } from './personal-mailbox-config'
import { workspacePool } from './workspace-db'
import { acquireWorkspaceMembership } from './workspace-membership-guard'
import type { MailboxTransactionGuard } from './mailbox-transaction-guard'
import { mailboxTriggerDepth, MAILBOX_NOTIFICATION_LIMIT } from './mailbox-notification-budget'
export { personalMailboxEnabled } from './personal-mailbox-config'

// Both personal Coordinator and Bot calls get cancellation/deadline custody.
// This guard is not a grant: authorize() holds the actual APP authority rows.
function guardedMailbox(userId: string, botId: string | null, workspaceId: string, authorize: (client: PoolClient) => Promise<void>, signal?: AbortSignal) {
  const guard: MailboxTransactionGuard = Object.assign(async (client: PoolClient, abort: AbortSignal) => {
    await authorize(client)
    if (botId) return acquireWorkspaceMembership(workspacePool, { userId, workspaceId }, abort)
    return { signal: abort, async check() { if (abort.aborted) throw new MailboxError('Mailbox authority cancelled', 403) }, async close() {} }
  }, { signal })
  return new SessionMailbox(pool, workspaceId, async (client, lease) => {
    await assertMailboxScope(userId, botId, workspaceId, client, lease?.workspaceClient)
    await authorize(client)
    await assertMailboxScope(userId, botId, workspaceId, client, lease?.workspaceClient)
  }, guard)
}

// Delivery is on by default, independently of the definition's explicit grant.
async function workerRecord(userId: string, runId: string) {
  const { rows: [run] } = await pool.query('select r."botId",r."deviceId",r."agentId",r.status,r."stopRequestedAt",r."leaseExpiresAt",b."workspaceId",coalesce(to_jsonb(r)->\'agentDefinition\'->>\'harness\',a.harness) as harness,to_jsonb(r)->\'agentDefinition\' as "agentDefinition" from agent_runs r join agents a on a.id=r."agentId" and a."userId"=r."userId" join devices d on d.id=r."deviceId" and d."ownerId"=r."userId" and d.enabled left join bots b on b.id=r."botId" and b."ownerId"=r."userId" where r.id=$1 and r."userId"=$2', [runId, userId])
  return run
}
async function assertMailboxScope(userId: string, botId: string | null, workspaceId: string, client?: PoolClient, workspaceClient?: Pick<PoolClient, 'query'>) {
  try {
    const scope = await agentScope(userId, botId, client, workspaceClient)
    if (botId && scope.workspaceId !== workspaceId) throw new Error('Scope changed')
  } catch (error) { throw Object.assign(new MailboxError('Mailbox owner/workspace scope revoked', 403), { cause: error }) }
}
export async function personalConversationMailboxAdvertised(userId: string, botId: string | null, executionId?: string): Promise<MailboxToolName[]> {
  if (!personalMailboxEnabled() || !executionId) return []
  try {
    const scope = await agentScope(userId, botId)
    return await mailboxGrantTools(pool, { userId, botId, workspaceId: scope.workspaceId ?? WORKSPACE_ID, executionId })
  } catch (error) { if (error instanceof MailboxError || (error instanceof Error && error.message === 'agentScopeNotFound')) return []; throw error }
}
/** The authenticated MCP router chooses its catalogue from host records,
 * independently of model arguments. A global flag cannot widen old snapshots. */
export async function personalWorkerMailboxAdvertised(userId: string, runId: string): Promise<MailboxToolName[]> {
  if (!personalMailboxEnabled()) return []
  const run = await workerRecord(userId, runId)
  const lease = run?.leaseExpiresAt == null ? NaN : new Date(run.leaseExpiresAt).getTime()
  const valid = Boolean(run?.deviceId && (!run.botId || run.workspaceId) && !run.stopRequestedAt && Number.isFinite(lease) && lease > Date.now()
    && ['queued', 'preparing', 'running', 'waiting_input', 'finishing'].includes(run.status)
    && personalWorkerMailboxScopeMatches(run.harness, run.agentDefinition, { botId: run.botId, workspaceId: run.workspaceId ?? WORKSPACE_ID }))
  if (!valid) return []
  try { await assertMailboxScope(userId, run.botId, run.workspaceId ?? WORKSPACE_ID)
    return await mailboxGrantTools(pool, { userId, botId: run.botId, workspaceId: run.workspaceId ?? WORKSPACE_ID,
    executionId: run.agentDefinition.parent.executionId, worker: run.agentDefinition }) }
  catch (error) { if (error instanceof MailboxError) return []; throw error }
}
/** 4e2 item 4: the text a run sends to a peer, masked with the run's secret set before it is stored. */
export async function maskWorkerMailboxInput(runId: string, rawInput: unknown): Promise<unknown> {
  return rawInput && typeof rawInput === 'object' && typeof (rawInput as { text?: unknown }).text === 'string'
    ? { ...rawInput, text: await (await import('@/lib/secrets/runtime')).maskForRun(runId, (rawInput as { text: string }).text) } : rawInput
}
export async function personalWorkerMailbox(userId: string, runId: string, rawInput: unknown, verifiedToken: string, signal?: AbortSignal) {
  // 4e2 item 4: a run's outgoing peer message text is stored; mask it with the run's secret set (MCP and HTTP paths).
  if (!personalMailboxEnabled()) return { status: 503, body: { error: 'personal_mailbox_unavailable' } }
  // Resolve the existing private Bot namespace from trusted records, never a
  // body field. Unbound runs retain main's existing device namespace.
  const run = await workerRecord(userId, runId)
  if (!run || !run.deviceId || (run.botId && !run.workspaceId)) return { status: 403, body: { error: 'Run namespace unavailable' } }
  const namespace = run.workspaceId ?? WORKSPACE_ID
  const scope = personalWorkerMailboxScopeStatus(run.harness, run.agentDefinition, { botId: run.botId, workspaceId: namespace })
  if (scope === 'unsupported') return { status: 409, body: { error: 'Worker mailbox capability is not frozen for this runtime' } }
  if (scope === 'changed') return { status: 403, body: { error: 'Worker mailbox scope changed' } }
  // Mask only after the owner/namespace/scope checks: a foreign or stale run never reaches the secret set.
  const input = await maskWorkerMailboxInput(runId, rawInput)
  const tokenHash = createHash('sha256').update(verifiedToken).digest('hex')
  return personalMailboxAction(input, async action => {
    const fence = workerMailboxFence({ userId, runId, botId: run.botId, deviceId: run.deviceId, agentId: run.agentId, workspaceId: namespace, tokenHash,
      snapshot: run.agentDefinition as WorkerDefinitionSnapshot, tool: `mailbox_${action}` }, personalMailboxEnabled)
    const store = guardedMailbox(userId, run.botId, namespace, fence, signal)
    const actor = await store.run(userId, runId, tokenHash,
      action === 'send' ? await executionMailboxTriggerDepth(userId, run.agentDefinition.parent.executionId) : MAILBOX_NOTIFICATION_LIMIT)
    return { store, actor }
  }, wakeAfterSend)
}
/** Host-only seam for an actual Coordinator/private Bot context. It is not
 * exposed as a caller-selected source mailbox in the public request schema. */
export async function personalConversationMailbox(userId: string, botId: string | null, input: unknown, scope?: PersonalNativeScope, executionId?: string, signal?: AbortSignal) {
  if (!personalMailboxEnabled()) return { status: 503, body: { error: 'personal_mailbox_unavailable' } }
  return personalMailboxAction(input, async action => {
    if (!executionId) throw new MailboxError('Explicit definition mailbox grant required', 403)
    let namespace = WORKSPACE_ID
    if (botId) {
      const { rows: [bot] } = await pool.query('select "workspaceId" from bots where id=$1 and "ownerId"=$2', [botId, userId])
      if (!bot) throw new MailboxError('Unknown private Bot', 404)
      namespace = bot.workspaceId
    }
    const nativeFence = scope ? nativeMailboxFence({ userId, botId, workspaceId: namespace, scope, action }, personalMailboxEnabled) : undefined
    const store = guardedMailbox(userId, botId, namespace, async client => {
      if (nativeFence) await nativeFence(client)
      else {
        if (!personalMailboxEnabled()) throw new MailboxError('personal_mailbox_unavailable', 503)
        if (botId && !(await client.query('SELECT id FROM bots WHERE id=$1 AND "ownerId"=$2 AND "workspaceId"=$3 FOR SHARE', [botId, userId, namespace])).rowCount) throw new MailboxError('Mailbox Bot scope unavailable', 403)
      }
      const tools = await mailboxGrantTools(client, { userId, botId, workspaceId: namespace, executionId }, true)
      if (!tools.includes(`mailbox_${action}`)) throw new MailboxError('Mailbox tool grant revoked', 403)
    }, signal)
    const actor = await store.conversation(userId, botId ? 'bot' : 'coordinator', botId ?? 'coordinator')
    // The host execution's consumed inbox batch determines notification depth.
    if (action === 'send') actor.notificationDepth = await executionMailboxTriggerDepth(userId, executionId)
    return { store, actor }
  }, wakeAfterSend)
}

async function executionMailboxTriggerDepth(userId: string, executionId: string): Promise<number> {
  // The owning, frozen parent execution supplies its Bot key. This also
  // handles an owned Bot's worker explicitly delegated by the Coordinator.
  const { rows } = await pool.query(`select e.kind,e."dedupeKey",e.payload from agent_kit_executions x
    join coordinator_events e on e."userId"=x.owner_id and e."botId" is not distinct from nullif(x.bot_key,'coordinator')::uuid
    where x.owner_id=$1 and x.id=$2 and e."deliveredAt"=(
      select max(previous."deliveredAt") from coordinator_events previous where previous."userId"=x.owner_id
        and previous."botId" is not distinct from nullif(x.bot_key,'coordinator')::uuid and previous."deliveredAt"<=x.started_at)`, [userId, executionId])
  return mailboxTriggerDepth(rows)
}

async function wakeAfterSend(userId: string) {
  // The message and notification event have committed. The existing durable
  // wake sweep recovers a process failure or an unavailable Workflow service.
  try { await (await import('@/lib/coordinator/wake')).wakeCoordinator(userId) }
  catch { console.error('Personal mailbox wake deferred to recovery') }
}

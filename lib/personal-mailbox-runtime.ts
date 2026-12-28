import { createHash } from 'node:crypto'
import 'server-only'
import { pool } from '@/lib/db'
import { WORKSPACE_ID } from '@/lib/device-link'
import { sessionMailbox } from './session-mailbox'
import type { PersonalNativeScope } from './personal-mailbox-fence'
import { personalMailboxAction } from './personal-mailbox-action'
import { personalWorkerMailboxScopeStatus, personalWorkerMailboxScopeMatches } from './personal-mailbox-capability'
import { mailboxGrantTools } from './personal-mailbox-grant'
import type { WorkerDefinitionSnapshot } from './agent-kit/worker'
import type { MailboxToolName } from '@mikka/protocol/mailbox'
import { MailboxError } from './mailbox-error'
import { agentScope } from './agent-kit/service'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns, bots } from './db/schema'
import { personalMailboxEnabled } from './personal-mailbox-config'
export { personalMailboxEnabled } from './personal-mailbox-config'

// Discovery and execution both use the frozen harness and the actual Bot owner.
// A private worker's mailbox namespace is distinct from the tenant of its work.
async function workerRecord(userId: string, runId: string) {
  const { rows: [run] } = await drizzle(pool).execute<{
    botId: string | null; deviceId: string; agentId: string; workspaceId: string | null; tenantId: string
    harness: string; agentDefinition: WorkerDefinitionSnapshot; live: boolean
  }>(sql`select r."botId",r."deviceId",r."agentId",b."workspaceId",r."workspaceId" as "tenantId",
      coalesce(r."agentDefinition"->>'harness',a.harness) as harness,r."agentDefinition",
      r.status in ('queued','preparing','running','waiting_input','finishing')
        and r."stopRequestedAt" is null and r."leaseExpiresAt">clock_timestamp() as live
    from ${agentRuns} r join agents a on a.id=r."agentId" and a."userId"=r."userId"
    join devices d on d.id=r."deviceId" and d."ownerId"=r."userId" and d.enabled
    left join ${bots} b on b.id=r."botId" and b."ownerId"=r."userId" and b."workspaceId"=r."workspaceId"
    where r.id=${runId} and r."userId"=${userId} and r."deletedAt" is null and r.kind<>'group_review'`)
  return run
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
  if (!run?.live || (run.botId && !run.workspaceId)) return []
  const workspaceId = run.workspaceId ?? WORKSPACE_ID
  if (!personalWorkerMailboxScopeMatches(run.harness, run.agentDefinition, { botId: run.botId, workspaceId })) return []
  try {
    await agentScope(userId, run.botId)
    return await mailboxGrantTools(pool, { userId, botId: run.botId, workspaceId,
      executionId: run.agentDefinition.parent!.executionId, worker: run.agentDefinition })
  } catch (error) { if (error instanceof MailboxError || (error instanceof Error && error.message === 'agentScopeNotFound')) return []; throw error }
}

export async function personalWorkerMailbox(userId: string, runId: string, rawInput: unknown, verifiedToken: string, signal?: AbortSignal) {
  if (!personalMailboxEnabled()) return { status: 503, body: { error: 'personal_mailbox_unavailable' } }
  return personalMailboxAction(rawInput, async command => {
    const run = await workerRecord(userId, runId)
    if (!run || (run.botId && !run.workspaceId)) throw new MailboxError('Run namespace unavailable')
    const workspaceId = run.workspaceId ?? WORKSPACE_ID
    const scope = personalWorkerMailboxScopeStatus(run.harness, run.agentDefinition, { botId: run.botId, workspaceId })
    if (scope === 'unsupported') throw new MailboxError('Worker mailbox capability is not frozen for this runtime', 409)
    if (scope === 'changed') throw new MailboxError('Worker mailbox scope changed')
    const tokenHash = createHash('sha256').update(verifiedToken).digest('hex')
    return sessionMailbox({ userId, botId: run.botId, workspaceId, executionId: run.agentDefinition.parent!.executionId,
      worker: run.agentDefinition, runId, tokenHash, deviceId: run.deviceId, agentId: run.agentId, tenantId: run.tenantId }, command, signal)
  }, signal)
}

/** The host supplies the conversation and optional native turn, never the model. */
export async function personalConversationMailbox(userId: string, botId: string | null, input: unknown, scope?: PersonalNativeScope, executionId?: string, signal?: AbortSignal) {
  if (!personalMailboxEnabled()) return { status: 503, body: { error: 'personal_mailbox_unavailable' } }
  return personalMailboxAction(input, async command => {
    if (!executionId) throw new MailboxError('Explicit definition mailbox grant required')
    let workspaceId = WORKSPACE_ID
    if (botId) {
      const { rows: [bot] } = await pool.query('select "workspaceId" from bots where id=$1 and "ownerId"=$2', [botId, userId])
      if (!bot) throw new MailboxError('Unknown private Bot', 404)
      workspaceId = bot.workspaceId
    }
    return sessionMailbox({ userId, botId, workspaceId, executionId, scope }, command, signal)
  }, signal)
}

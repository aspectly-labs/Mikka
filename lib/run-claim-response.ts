import 'server-only'
import { and, eq } from 'drizzle-orm'
import { db, pool, withDatabaseClient } from '@/lib/db'
import { revalidateExecutionIdentity, ExecutionIdentityError, ExecutionMcpAuthorityError } from '@/lib/execution-identity'
import { agentRuns, devices, issues } from '@/lib/db/schema'
import { McpValidationError } from '@/lib/plugins/contracts'
import { mayCompleteIssue, withRunWorkspace } from '@/lib/run-completion'
import { standaloneRunBound } from '@/lib/tenant-data/thread-bindings'
import { authorizeBlueprintWorker, type BlueprintGrant } from '@/lib/factory/blueprint-authority'

type Run = typeof agentRuns.$inferSelect
type ClaimTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type ResourceFence = (run: Run, tx: ClaimTransaction, blueprint: BlueprintGrant) => Promise<boolean>
/** Why the response was refused while the run was still this claim's: 'revoked' when access itself
 * changed, 'requeue' when the same run can go ahead on a fresh claim. Not called when the run is no
 * longer this claim's (stopped, retried, another lease), which the caller must not touch. */
export type ClaimRefusal = (kind: 'revoked' | 'requeue') => void

/** Authorize the response after all asynchronous claim preparation. Retirement
 * uses the same issue -> run locks. Building the response synchronously here
 * gives it an authorization point before retirement, or refuses it afterwards.
 * Bytes already handed to the transport cannot be recalled. No provider IO or
 * additional database work belongs in the response builder. */
export async function authorizedClaimResponse(userId: string, hint: Pick<Run, 'id' | 'issueId' | 'agentId' | 'deviceId' | 'deviceRepoId'>, leaseExpiresAt: string, respond: (run: Run) => Response, authorizeResources?: ResourceFence, refused?: ClaimRefusal): Promise<Response | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      const [stored] = await db.select({ workspaceId: agentRuns.workspaceId }).from(agentRuns)
        .where(and(eq(agentRuns.id, hint.id), eq(agentRuns.userId, userId))).limit(1)
      if (!stored?.workspaceId) return null
      return await withRunWorkspace(userId, stored.workspaceId, () => claimResponseTransaction(userId, hint, leaseExpiresAt, respond, stored.workspaceId!, authorizeResources, refused))
    }
    catch (error) {
      const failure = error instanceof McpValidationError ? error.cause : error
      const cause = failure instanceof Error && failure.cause ? failure.cause : failure
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : null
      // A heartbeat may already hold the run before its issue-scope trigger.
      // Retry only a rolled-back local transaction, never claim/provider IO.
      if (attempt >= 2 || (code !== '40P01' && code !== '40001')) throw error
    }
  }
}

async function claimResponseTransaction(userId: string, hint: Pick<Run, 'id' | 'issueId' | 'agentId' | 'deviceId' | 'deviceRepoId'>, leaseExpiresAt: string, respond: (run: Run) => Response, workspaceId: string, authorizeResources?: ResourceFence, refused?: ClaimRefusal) {
  const client = await pool.connect()
  try {
    return await withDatabaseClient(client, () => db.transaction(async tx => {
      if (!hint.deviceId) return null
      const blueprint = await authorizeBlueprintWorker(client, { userId, workspaceId, runId: hint.id, deviceId: hint.deviceId })
      const threadId = hint.issueId ? undefined : await standaloneRunBound(client, userId, workspaceId, hint.id, true)
      if (hint.issueId) {
        const [issue] = await tx.select().from(issues).where(eq(issues.id, hint.issueId)).for('update')
        if (!issue || !await mayCompleteIssue(issue, userId, workspaceId)) { refused?.('revoked'); return null }
      } else if (!threadId) { refused?.('revoked'); return null }
      const [row] = await tx.select({ run: agentRuns, enabled: devices.enabled }).from(agentRuns)
        .innerJoin(devices, eq(devices.id, agentRuns.deviceId))
        .where(and(eq(agentRuns.id, hint.id), eq(agentRuns.userId, userId), eq(devices.ownerId, userId)))
        .for('update', { of: agentRuns })
      if (!row) return null
      const run = row.run
      if (run.workspaceId !== workspaceId || run.issueId !== hint.issueId || run.deviceId !== hint.deviceId || run.agentId !== hint.agentId || run.deviceRepoId !== hint.deviceRepoId || run.status !== 'preparing' || run.stopRequestedAt || !run.leaseExpiresAt || run.leaseExpiresAt.toISOString() !== leaseExpiresAt || run.leaseExpiresAt.getTime() <= Date.now()) return null
      // Only the same still-preparing lease can be settled as revoked.
      if (!blueprint) { refused?.('revoked'); return null }
      if (threadId && (run.threadId !== threadId || run.deletedAt ||
        await standaloneRunBound(client, userId, workspaceId, run.id) !== threadId)) { refused?.('revoked'); return null }
      // Scheduling was turned off on the device: the run waits, queued, until it is on again.
      if (!row.enabled) { refused?.('requeue'); return null }
      try {
        const identity = await revalidateExecutionIdentity(pool, run)
        if (identity && identity.workspaceId !== workspaceId) { refused?.('revoked'); return null }
      }
      catch (error) {
        if (error instanceof ExecutionIdentityError && !(error instanceof ExecutionMcpAuthorityError)) { refused?.('revoked'); return null }
        throw error
      }
      if (authorizeResources && !await authorizeResources(run, tx, blueprint)) return null
      return respond(run)
    }))
  } finally { client.release() }
}

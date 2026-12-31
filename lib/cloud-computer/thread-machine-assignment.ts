import 'server-only'
import { isDeepStrictEqual } from 'node:util'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, deviceTokens } from '../db/schema'
import { runtimeRequestOptions } from '../computer/official-runtime'
import { ComputerError } from '../computer/store'
import { lockPendingTaskStartup } from '../computer/queued-thread-placeholder'
import { authorizeBlueprintWorker } from '../factory/blueprint-authority'
import type { ProvisionContext } from './thread-machine-bootstrap'

/** Lock the current assignment before the run and machine rows. Leave a
 * stopped run available to the stop acknowledgement path in the caller. */
export async function lockStartupAssignment(ctx: ProvisionContext, pending: boolean) {
  if (ctx.refreshRuntime) return
  ctx.blueprint = await authorizeBlueprintWorker(ctx.client, { ...ctx.actor, runId: ctx.runId }) ?? undefined
  if (pending) await lockPendingTaskStartup(ctx.client, ctx.actor, ctx.runId)
}

/** A terminal runtime refresh sends no initial run. A subsequent assignment
 * requires its own claim. All other starts keep the grant across provisioning. */
export async function verifyWorkerAssignment(ctx: ProvisionContext, deviceId?: string) {
  if (ctx.refreshRuntime) return
  const current = await authorizeBlueprintWorker(ctx.client, { ...ctx.actor, runId: ctx.runId, deviceId })
  if (!current || !isDeepStrictEqual(current, ctx.blueprint)) throw new ComputerError(409, 'Thread provisioning cancelled')
}

/** An upload can outlive its grant. Retire only this unpublished credential
 * if the upload fails or the worker lost the assignment before activation. */
export async function stageWorkerBootstrap(ctx: ProvisionContext, deviceId: string, tokenHash: string,
  uploads: { path: string; data: string }[]) {
  const { actor, runId, client, sandbox, leaseId } = ctx
  try {
    if (ctx.workerBroker?.active) ctx.workerBroker.assertAwaitingUpload()
    await sandbox!.files.write(uploads, { user: 'root', useOctetStream: false, ...runtimeRequestOptions(ctx.refreshBudget) })
    if (!ctx.refreshRuntime) {
      // Upload can outlive the reservation. Check both publication paths
      // before either one can wake a daemon that has already been replaced.
      const publication = new PgDialect().sqlToQuery(sql`SELECT 1 FROM thread_machines m
        JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId" AND r."workspaceId"=m."workspaceId"
        WHERE m."runId"=${runId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}
          AND m."sandboxId"=${sandbox!.sandboxId} AND m."workerLeaseId"=${leaseId} AND m."workerLeaseUntil">clock_timestamp()
          AND m.state<>'ended' AND m."deviceId"=${deviceId} AND m."repoId"=r."deviceRepoId" AND r."deviceId"=m."deviceId"
          AND r.status='queued' AND r."stopRequestedAt" IS NULL AND r."deletedAt" IS NULL`)
      if (!(await client.query(publication.sql, publication.params)).rowCount) throw new ComputerError(409, 'Thread provisioning cancelled')
    }
    ctx.refreshPhase = ctx.timings.next('start_worker')
    // Upload may have outlived the attempt. The broker and the legacy worker
    // must both pass through this last check on the newly bound device.
    await verifyWorkerAssignment(ctx, deviceId)
  } catch (error) {
    await drizzle(client).update(deviceTokens).set({ revokedAt: sql`now()` }).where(and(
      eq(deviceTokens.boundDeviceId, deviceId), eq(deviceTokens.userId, actor.userId),
      eq(deviceTokens.boundWorkspaceId, actor.workspaceId), eq(deviceTokens.tokenHash, tokenHash),
      isNull(deviceTokens.revokedAt),
    ))
    throw error
  }
}

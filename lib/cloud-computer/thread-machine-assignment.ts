import 'server-only'
import { isDeepStrictEqual } from 'node:util'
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

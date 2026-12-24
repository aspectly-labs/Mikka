import 'server-only'
import type { PoolClient } from 'pg'
import { ComputerError } from '../computer/store'
import type { agentRuns } from '../db/schema'
import { hasCurrentApprovedThreadQueue, readApprovedEmptyThreadQueue } from '../tenant-data/thread-bindings'

export class ApprovedQueueStartRefused extends ComputerError {
  constructor(readonly reason: 'hidden' | 'owner_ended') { super(404, 'Thread unavailable') }
}

/** The current Run is already locked. Deleting an unreserved native queue wins
 * before adoption or a worker lease; after reservation its machine owns cleanup.
 * Only the original Factory handoff supplies an execution window. */
export async function assertApprovedQueueMayStart(tx: Pick<PoolClient, 'query'>,
  run: Pick<typeof agentRuns.$inferSelect, 'id' | 'userId' | 'workspaceId' | 'kind' | 'status' | 'deletedAt' | 'stopRequestedAt'>, resumeBy?: number) {
  if (run.status !== 'queued' || run.kind !== 'implement' || !run.workspaceId) return
  const owner = { ownerId: run.userId, workspaceId: run.workspaceId }
  if ((run.deletedAt || resumeBy === undefined) && await readApprovedEmptyThreadQueue(tx, owner, run.id, 'original'))
    throw new ApprovedQueueStartRefused(run.deletedAt ? 'hidden' : 'owner_ended')
  if (resumeBy !== undefined && (run.deletedAt || run.stopRequestedAt || Date.now() >= resumeBy ||
    !await hasCurrentApprovedThreadQueue(tx, owner, run.id)))
    throw new ApprovedQueueStartRefused('owner_ended')
}

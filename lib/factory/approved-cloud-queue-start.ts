import 'server-only'
import type { PoolClient } from 'pg'
import { ComputerError } from '../computer/store'
import type { agentRuns } from '../db/schema'
import { approvedEmptyCloudQueueSql, currentApprovedCloudQueueSql } from './approved-empty-cloud-queue'

export class ApprovedQueueStartRefused extends ComputerError {
  constructor(readonly reason: 'hidden' | 'owner_ended') { super(404, 'Thread unavailable') }
}

/** The current Run is already locked. Deleting an unreserved native queue wins
 * before adoption or a worker lease; after reservation its machine owns cleanup.
 * Only the original Factory handoff supplies an execution window. */
export async function assertApprovedQueueMayStart(tx: Pick<PoolClient, 'query'>,
  run: Pick<typeof agentRuns.$inferSelect, 'id' | 'kind' | 'status' | 'deletedAt' | 'stopRequestedAt'>, resumeBy?: number) {
  if (run.status !== 'queued' || run.kind !== 'implement') return
  if ((run.deletedAt || resumeBy === undefined) &&
    (await tx.query(`SELECT 1 FROM agent_runs r WHERE r.id=$1 AND ${approvedEmptyCloudQueueSql('r')}`, [run.id])).rowCount)
    throw new ApprovedQueueStartRefused(run.deletedAt ? 'hidden' : 'owner_ended')
  if (resumeBy !== undefined && (run.deletedAt || run.stopRequestedAt || Date.now() >= resumeBy ||
    !(await tx.query(`SELECT 1 FROM agent_runs r WHERE r.id=$1 AND ${currentApprovedCloudQueueSql('r')}`, [run.id])).rowCount))
    throw new ApprovedQueueStartRefused('owner_ended')
}

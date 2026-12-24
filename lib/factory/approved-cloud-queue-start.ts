import 'server-only'
import type { PoolClient } from 'pg'
import { ComputerError } from '../computer/store'
import type { agentRuns } from '../db/schema'
import { currentApprovedCloudQueueSql, pristineNativeCloudQueueSql } from './approved-empty-cloud-queue'

export class ApprovedQueueStartRefused extends ComputerError {
  constructor(readonly reason: 'hidden' | 'owner_ended') { super(404, 'Thread unavailable') }
}

/** The current Run is already locked. Deleting an unreserved native queue wins
 * before adoption or a worker lease; after reservation its machine owns cleanup. */
export async function assertApprovedQueueMayStart(tx: Pick<PoolClient, 'query'>,
  run: Pick<typeof agentRuns.$inferSelect, 'id' | 'status' | 'deletedAt' | 'stopRequestedAt'>, resumeBy?: number) {
  if (run.status !== 'queued') return
  if (run.deletedAt && (await tx.query(`SELECT 1 FROM agent_runs r WHERE r.id=$1 AND ${pristineNativeCloudQueueSql('r')}`, [run.id])).rowCount)
    throw new ApprovedQueueStartRefused('hidden')
  if (resumeBy !== undefined && (run.deletedAt || run.stopRequestedAt || Date.now() >= resumeBy ||
    !(await tx.query(`SELECT 1 FROM agent_runs r WHERE r.id=$1 AND ${currentApprovedCloudQueueSql('r')}`, [run.id])).rowCount))
    throw new ApprovedQueueStartRefused('owner_ended')
}

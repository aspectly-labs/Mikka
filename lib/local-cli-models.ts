import type { PoolClient } from 'pg'
import { deviceSessionOpenSql } from './device-presence'
import type { HarnessInfo } from '@mikka/protocol/harness'
import { localCliModels, type OrderHarness } from './model-order-plan'

/** The entry ID for a local CLI is the selected Agent registration. Bind that
 * single registration to its owner and local device, never search other hosts. */
export async function readLocalCliModels(query: Pick<PoolClient, 'query'>, ownerId: string, harness: OrderHarness | 'cursor', agentId: string, deviceId?: string) {
  const { rows: [device] } = await query.query<{ harnesses: HarnessInfo[] }>(
    `SELECT d.harnesses FROM devices d JOIN agents a ON a."deviceId"=d.id AND a."userId"=d."ownerId"
      WHERE d."ownerId"=$1 AND a.id=$2 AND a.harness=$3 AND ($4::uuid IS NULL OR d.id=$4)
        AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
        AND ${deviceSessionOpenSql()}
      FOR SHARE OF a,d`, [ownerId,agentId,harness,deviceId ?? null])
  return localCliModels(device?.harnesses ?? [], harness)
}

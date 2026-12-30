import 'server-only'
import { sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import type { ThreadForemanInput } from '@mikka/protocol/eve-foreman'
import { bots, devices, factoryTasks, threads } from '../db/schema'
import { pgStatement } from './pg-statement'

type Query = Pick<PoolClient, 'query'>
export type DeviceModelOwner = { ownerId: string; workspaceId: string }
export type DeviceRow = {
  id: string; name: string; model: string; models: string[]; available: boolean
  picked: string | null; preferred: string | null
}
type Job = ThreadForemanInput & { leaseId: string; message: string; model: string }

export async function readDeviceModels(client: Query, scope: DeviceModelOwner, botId: string) {
  const result = await client.query<DeviceRow>(...pgStatement(sql`SELECT f.device_id AS id,d.name,f.model,f.models,
      d.enabled AND d."removedAt" IS NULL AND f.seen_at>clock_timestamp()-interval '60 seconds' AS available,
      p.device_id AS picked,p.model AS preferred
    FROM device_foremen f JOIN ${devices} d ON d.id=f.device_id AND d."ownerId"=f.owner_id AND d.kind='local'
    JOIN ${bots} b ON b.id=${botId} AND b."workspaceId"=${scope.workspaceId} AND b."ownerId"=f.owner_id AND b."archivedAt" IS NULL
    LEFT JOIN bot_device_models p ON p.bot_id=b.id AND p.owner_id=f.owner_id AND p.workspace_id=b."workspaceId"
    WHERE f.owner_id=${scope.ownerId} ORDER BY f.configured_at,f.device_id`))
  return result.rows
}

export function saveDeviceModel(client: Query, scope: DeviceModelOwner, botId: string, deviceId: string, model: string) {
  return client.query(...pgStatement(sql`INSERT INTO bot_device_models(bot_id,owner_id,workspace_id,device_id,model)
      SELECT b.id,f.owner_id,b."workspaceId",f.device_id,${model} FROM ${bots} b
      JOIN device_foremen f ON f.owner_id=b."ownerId" AND f.device_id=${deviceId} AND ${model}=ANY(f.models)
      WHERE b.id=${botId} AND b."ownerId"=${scope.ownerId} AND b."workspaceId"=${scope.workspaceId} AND b."archivedAt" IS NULL
      ON CONFLICT(bot_id) DO UPDATE SET device_id=EXCLUDED.device_id,model=EXCLUDED.model
      WHERE bot_device_models.owner_id=EXCLUDED.owner_id AND bot_device_models.workspace_id=EXCLUDED.workspace_id`))
}

// The authenticated device can lease work from any of its owner's workspaces.
// The turn, thread, Bot and active Factory attempt must all agree on that workspace.
export async function claimDeviceTurn(client: PoolClient, actor: {ownerId: string; deviceId: string; tokenId: string}, leaseId: string) {
  const { rows: [job] } = await client.query<Job>(...pgStatement(sql`WITH candidate AS (
      SELECT f.attempt_id FROM factory_thread_turns f
      JOIN device_foremen p ON p.device_id=f.execution_device_id AND p.owner_id=f.owner_id AND f.runtime->>'model'=ANY(p.models)
      JOIN ${devices} d ON d.id=p.device_id AND d."ownerId"=p.owner_id AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
      JOIN ${threads} t ON t.id=f.thread_id AND t.owner_id=f.owner_id AND t.workspace_id=f.workspace_id
        AND t.bot_id=f.bot_id AND t.environment_id=f.environment_id AND t.archived_at IS NULL
      JOIN ${bots} b ON b.id=f.bot_id AND b."ownerId"=f.owner_id AND b."workspaceId"=f.workspace_id
        AND b."environmentId"=f.environment_id AND b."archivedAt" IS NULL
      JOIN ${factoryTasks} ft ON ft."attemptId"=f.attempt_id AND ft."userId"=f.owner_id AND ft."botId"=f.bot_id
        AND ft."workspaceId"=f.workspace_id AND ft."threadId"=f.thread_id AND ft.reason='foreman' AND ft.status='running'
      WHERE f.execution_device_id=${actor.deviceId} AND f.owner_id=${actor.ownerId} AND f.outcome IS NULL AND f.stop_requested_at IS NULL
        AND (f.lease_until IS NULL OR f.lease_until<=clock_timestamp())
      ORDER BY f.created_at LIMIT 1 FOR UPDATE OF f SKIP LOCKED)
      UPDATE factory_thread_turns f SET session_id=${leaseId},lease_token_id=${actor.tokenId},lease_until=clock_timestamp()+interval '45 seconds'
        FROM candidate c WHERE c.attempt_id=f.attempt_id
      RETURNING f.attempt_id AS "attemptId", f.thread_id AS "threadId", f.workspace_id AS "workspaceId",
        f.owner_id AS "ownerId", f.bot_id AS "botId", f.message, f.runtime->>'model' AS model,f.session_id AS "leaseId"`))
  return job
}

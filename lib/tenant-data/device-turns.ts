import 'server-only'
import { sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import type { ThreadForemanInput } from '@mikka/protocol/eve-foreman'
import { bots, devices, factoryTasks, threads } from '../db/schema'
import { deviceSessionOpenSql } from '../device-presence'
import { pgStatement } from './pg-statement'

type Query = Pick<PoolClient, 'query'>
export type DeviceModelOwner = { ownerId: string; workspaceId: string }
export type DeviceRow = {
  id: string; name: string; model: string; models: string[]; available: boolean
  picked: string | null; preferred: string | null
}
type Job = ThreadForemanInput & {
  automation: unknown
  quote: string | null
  branchContext: string | null
  referencedFiles: unknown
  repositories: unknown
  repositoryKey: string | null
  message: string
  model: string
}

// Both the picker and admission use the model list reported on this connection.
export const foremanAvailable = `d.enabled AND ${deviceSessionOpenSql()} AND f.token_id IS NOT NULL AND f.configured_at>=d."sessionOpenedAt"`

export async function readDeviceModels(client: Query, scope: DeviceModelOwner, botId: string) {
  const result = await client.query<DeviceRow>(...pgStatement(sql`SELECT f.device_id AS id,d.name,f.model,f.models,
      ${sql.raw(foremanAvailable)} AS available,
      p.device_id AS picked,p.model AS preferred
    FROM device_foremen f JOIN ${devices} d ON d.id=f.device_id AND d."ownerId"=f.owner_id AND d.kind='local' AND d."removedAt" IS NULL
    JOIN ${bots} b ON b.id=${botId} AND b."workspaceId"=${scope.workspaceId} AND b."ownerId"=f.owner_id AND b."archivedAt" IS NULL
    LEFT JOIN bot_device_models p ON p.bot_id=b.id AND p.owner_id=f.owner_id AND p.workspace_id=b."workspaceId"
    WHERE f.owner_id=${scope.ownerId} ORDER BY f.configured_at,f.device_id`))
  return result.rows
}

export async function storedForemanDevice(client: Query, scope: DeviceModelOwner, botId: string) {
  const { rows: [choice] } = await client.query<{ device_id: string }>(
    'SELECT device_id FROM bot_device_models WHERE bot_id=$1 AND owner_id=$2 AND workspace_id=$3 FOR SHARE',
    [botId, scope.ownerId, scope.workspaceId])
  return choice?.device_id
}

/** Release an inactive local choice only after the owner picked a valid
 * replacement. A concurrently paired device still takes precedence. */
export async function clearInactiveDeviceChoice(client: Query, scope: DeviceModelOwner, botId: string) {
  await client.query(`DELETE FROM bot_device_models p WHERE p.bot_id=$1 AND p.owner_id=$2 AND p.workspace_id=$3
    AND NOT EXISTS (SELECT 1 FROM device_foremen f JOIN devices d ON d.id=f.device_id
      AND d."ownerId"=f.owner_id AND d.kind='local' AND d."removedAt" IS NULL WHERE f.owner_id=p.owner_id)`, [botId, scope.ownerId, scope.workspaceId])
}

export function saveDeviceModel(client: Query, scope: DeviceModelOwner, botId: string, deviceId: string, model: string, onlyIfUnset = false) {
  return client.query(...pgStatement(sql`INSERT INTO bot_device_models(bot_id,owner_id,workspace_id,device_id,model)
      SELECT b.id,f.owner_id,b."workspaceId",f.device_id,${model} FROM ${bots} b
      JOIN device_foremen f ON f.owner_id=b."ownerId" AND f.device_id=${deviceId} AND ${model}=ANY(f.models)
      WHERE b.id=${botId} AND b."ownerId"=${scope.ownerId} AND b."workspaceId"=${scope.workspaceId} AND b."archivedAt" IS NULL
      ON CONFLICT(bot_id) DO UPDATE SET device_id=EXCLUDED.device_id,model=EXCLUDED.model
      WHERE bot_device_models.owner_id=EXCLUDED.owner_id AND bot_device_models.workspace_id=EXCLUDED.workspace_id
        AND (NOT ${onlyIfUnset} OR (bot_device_models.device_id,bot_device_models.model) = (EXCLUDED.device_id,EXCLUDED.model))`))
}

type DeviceActor = { ownerId: string; deviceId: string; tokenId: string }

function pendingTurns(actor: DeviceActor, includeAutomation = false) {
  return sql`FROM factory_thread_turns f
      JOIN device_foremen p ON p.device_id=f.execution_device_id AND p.owner_id=f.owner_id AND f.runtime->>'model'=ANY(p.models)
      JOIN ${devices} d ON d.id=p.device_id AND d."ownerId"=p.owner_id AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
      JOIN ${threads} t ON t.id=f.thread_id AND t.owner_id=f.owner_id AND t.workspace_id=f.workspace_id
        AND t.bot_id=f.bot_id AND t.environment_id=f.environment_id AND t.archived_at IS NULL
      JOIN ${bots} b ON b.id=f.bot_id AND b."ownerId"=f.owner_id AND b."workspaceId"=f.workspace_id
        AND b."environmentId"=f.environment_id AND b."archivedAt" IS NULL
      JOIN ${factoryTasks} ft ON ft."attemptId"=f.attempt_id AND ft."userId"=f.owner_id AND ft."botId"=f.bot_id
        AND ft."workspaceId"=f.workspace_id AND ft."threadId"=f.thread_id AND ft.reason='foreman' AND ft.status='running'
      WHERE f.execution_device_id=${actor.deviceId} AND f.owner_id=${actor.ownerId} AND f.outcome IS NULL AND f.stop_requested_at IS NULL
        AND (${includeAutomation}::boolean OR NOT (f.settings ? 'automation'))
        AND ${sql.raw(deviceSessionOpenSql())} AND p.configured_at>=d."sessionOpenedAt"
        AND f.execution_token_id=p.token_id AND p.token_id=${actor.tokenId}`
}

// Only scope IDs cross the workspace boundary before authorization. Recheck
// eligibility under the selected workspace before returning any content.
export async function pendingDeviceWorkspaces(client: Query, actor: DeviceActor, includeAutomation = false) {
  const { rows } = await client.query<{ workspaceId: string }>(...pgStatement(sql`
    SELECT f.workspace_id AS "workspaceId" ${pendingTurns(actor, includeAutomation)}
    GROUP BY f.workspace_id ORDER BY MIN(f.created_at), f.workspace_id`))
  return rows
}

export async function readDeviceTurn(client: Query, actor: DeviceActor, workspaceId: string, includeAutomation = false) {
  const { rows: [job] } = await client.query<Job>(...pgStatement(sql`
    SELECT f.attempt_id AS "attemptId", f.thread_id AS "threadId", f.workspace_id AS "workspaceId",
      f.owner_id AS "ownerId", f.bot_id AS "botId", f.message, f.settings->'automation' AS automation,
      f.settings#>>'{reference,quote}' AS quote, f.settings#>>'{branchContext,transcript}' AS "branchContext",
      f.settings->'referencedFiles' AS "referencedFiles", f.settings->'repositories' AS repositories,
      f.settings->>'repositoryKey' AS "repositoryKey", f.runtime->>'model' AS model
    ${pendingTurns(actor, includeAutomation)} AND f.workspace_id=${workspaceId}
    ORDER BY f.created_at,f.attempt_id LIMIT 1`))
  return job
}

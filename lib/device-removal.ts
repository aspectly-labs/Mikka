import 'server-only'
import { DatabaseError, type PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { pool } from '@/lib/db'
import { bots, factoryAttempts, factoryTasks, threads } from '@/lib/db/schema'
import { DEVICE_DESCRIPTION_MAX, DEVICE_NAME_MAX } from './device-name'
import { deviceIsOnline } from '@/lib/device-presence'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { DEVICE_UNINSTALL_GRACE_MS, enqueueDeviceCommand } from '@/lib/device-management'
import { ownerListChanged } from '@/lib/live/lists'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { cancelPendingTurn } from '@/lib/threads/foreman-runtime'

/** Run states where the daemon may still be working on the device. */
const LIVE_RUN_STATUSES = ['queued', 'preparing', 'running', 'paused', 'waiting_input', 'finishing'] as const

function parseDeviceName(name: unknown): string {
  if (typeof name !== 'string') throw new ActionFailureError('validationNameRequired')
  const trimmed = name.trim()
  if (!trimmed) throw new ActionFailureError('validationNameRequired')
  if (trimmed.length > DEVICE_NAME_MAX) throw new ActionFailureError('deviceNameTooLong')
  return trimmed
}

function deviceId(id: unknown): string {
  const parsed = z.uuid().safeParse(id)
  if (!parsed.success) throw new ActionFailureError('deviceNotFound')
  return parsed.data
}

/** Both scheduling switches hold the device lock. Never redeliver a withdrawn attempt on re-enable. */
export async function cancelDeviceForemanTurns(client: PoolClient, userId: string, id: string) {
  const pending = await drizzle(client).execute<{ workspaceId: string; threadId: string; attemptId: string }>(sql`
    SELECT f.workspace_id AS "workspaceId", f.thread_id AS "threadId", f.attempt_id AS "attemptId"
    FROM factory_thread_turns f
    JOIN ${threads} t ON t.id=f.thread_id AND t.owner_id=f.owner_id AND t.bot_id=f.bot_id
      AND t.workspace_id=f.workspace_id AND t.environment_id=f.environment_id AND t.archived_at IS NULL
    JOIN ${bots} b ON b.id=t.bot_id AND b."ownerId"=t.owner_id AND b."workspaceId"=t.workspace_id
      AND b."environmentId"=t.environment_id AND b."archivedAt" IS NULL
    JOIN ${factoryAttempts} a ON a.id=f.attempt_id AND a."runId" IS NULL AND a.stage='clarify'
    JOIN ${factoryTasks} ft ON ft.id=a."taskId" AND ft."attemptId"=a.id AND ft."threadId"=t.id
      AND ft."userId"=t.owner_id AND ft."workspaceId"=t.workspace_id AND ft."botId"=t.bot_id AND ft."issueId" IS NULL
    WHERE f.owner_id=${userId} AND f.execution_device_id=${id} AND f.outcome IS NULL
    ORDER BY f.attempt_id FOR UPDATE OF f`)
  for (const turn of pending.rows)
    await cancelPendingTurn(client, userId, turn.workspaceId, turn.threadId, turn.attemptId)
}

export async function setOwnedDeviceEnabled(userId: string, id: string, enabled: boolean): Promise<{ success: true }> {
  await writeTransaction(pool, async client => {
    const locked = await client.query(`SELECT id FROM devices
      WHERE id=$1 AND "ownerId"=$2 AND kind='local' AND "removedAt" IS NULL FOR UPDATE`, [id, userId])
    if (!locked.rowCount) throw new ActionFailureError('deviceNotFound')
    await client.query(`UPDATE devices SET enabled=$2,"updatedAt"=now() WHERE id=$1`, [id, enabled])
    if (!enabled) await cancelDeviceForemanTurns(client, userId, id)
    await ownerListChanged(client, userId, ['thread_list', 'device_list'])
  })
  notifyDeviceWork(id)
  return { success: true }
}

/**
 * Renames one of the person's local devices. The name is locked, so the
 * daemon's next register keeps it instead of its hostname.
 */
export async function renameOwnedDevice(userId: string, id: unknown, name: unknown): Promise<{ id: string; name: string }> {
  const target = deviceId(id)
  const value = parseDeviceName(name)
  const { rows } = await pool.query(`UPDATE devices SET name=$3,"nameLocked"=true,"updatedAt"=now()
    WHERE id=$1 AND "ownerId"=$2 AND kind='local' AND "removedAt" IS NULL RETURNING id,name`, [target, userId, value])
  if (!rows[0]) throw new ActionFailureError('deviceNotFound')
  await ownerListChanged(pool, userId, ['thread_list', 'device_list'])
  return { id: rows[0].id, name: rows[0].name }
}

/** A private note on an owned local device. Daemon registration does not write this field. */
export async function setOwnedDeviceDescription(userId: string, id: unknown, description: unknown): Promise<{ id: string; description: string | null }> {
  const target = deviceId(id)
  const parsed = z.string().trim().max(DEVICE_DESCRIPTION_MAX).safeParse(description)
  if (!parsed.success || parsed.data.includes('\0')) throw new ActionFailureError('agentInvalidInput')
  // Lock the owned row before comparing so a concurrent save or removal has one order.
  const { rows: [row] } = await pool.query<{ id: string; changed: boolean }>(
    `WITH owned AS (
       SELECT id, description FROM devices WHERE id=$1 AND "ownerId"=$2 AND kind='local' AND "removedAt" IS NULL FOR UPDATE
     ), changed AS (
       UPDATE devices SET description=$3, "updatedAt"=now() FROM owned
       WHERE devices.id=owned.id AND owned.description IS DISTINCT FROM $3 RETURNING devices.id
     ) SELECT owned.id, EXISTS(SELECT 1 FROM changed) AS changed FROM owned`,
    [target, userId, parsed.data || null],
  )
  if (!row) throw new ActionFailureError('deviceNotFound')
  if (row.changed) await ownerListChanged(pool, userId, ['device_list'])
  return { id: row.id, description: parsed.data || null }
}

/**
 * Removes one of the person's local devices from settings.
 *
 * Refused while a thread is live on it. Otherwise the agents detach, the
 * Foreman registration retires and the device becomes a disabled tombstone. An online
 * daemon receives uninstall, with credentials restricted until receipt or expiry;
 * offline credentials are revoked immediately. History references remain intact.
 */
export async function removeOwnedDevice(userId: string, id: unknown): Promise<{ id: string; revokedTokens: number; uninstall: 'queued' | 'not_possible' }> {
  const target = deviceId(id)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Existing Worker admission can lock agents before the device.
    await client.query(`SELECT id FROM agents WHERE "deviceId"=$1 AND "userId"=$2 FOR UPDATE`, [target, userId])
    // A Foreman handing work to an agent takes the device first. Refuse
    // contention instead of waiting on a peer that may need our agent locks.
    const device = await client.query(`SELECT id,"sessionOpenedAt","sessionClosedAt" FROM devices WHERE id=$1 AND "ownerId"=$2 AND kind='local' AND "removedAt" IS NULL FOR UPDATE NOWAIT`, [target, userId])
    if (!device.rowCount) throw new ActionFailureError('deviceNotFound')
    const live = await client.query(`SELECT 1 FROM agent_runs WHERE "deviceId"=$1 AND status = ANY($2::text[]) LIMIT 1`, [target, [...LIVE_RUN_STATUSES]])
    if (live.rowCount) throw new ActionFailureError('deviceHasActiveRuns')
    // A queued or disconnected Foreman can still answer without a Worker.
    const pending = await client.query(`SELECT 1 FROM factory_thread_turns
      WHERE execution_device_id=$1 AND owner_id=$2 AND outcome IS NULL LIMIT 1`, [target, userId])
    if (pending.rowCount) throw new ActionFailureError('deviceHasActiveRuns')
    // Admission can hold the registration while waiting for our device lock.
    // Keep each Bot's saved choice until its owner explicitly replaces it.
    await client.query(`DELETE FROM device_foremen WHERE device_id=(
      SELECT device_id FROM device_foremen WHERE device_id=$1 AND owner_id=$2 FOR UPDATE NOWAIT
    )`, [target, userId])
    const row = device.rows[0]
    const online = deviceIsOnline(row)
    if (online) await enqueueDeviceCommand(userId, target, 'uninstall', client, { notify: false })
    const revoked = await client.query(`WITH changed AS (
      UPDATE device_tokens SET "revokedAt"=CASE WHEN $3::boolean THEN NULL ELSE now() END,
        "revokedBy"=CASE WHEN $3::boolean THEN "revokedBy" ELSE $2 END,
        "expiresAt"=CASE WHEN $3::boolean THEN LEAST("expiresAt",$4::timestamptz) ELSE "expiresAt" END
      WHERE "userId"=$2 AND "revokedAt" IS NULL
        AND (id IN (SELECT "tokenId" FROM device_token_devices WHERE "deviceId"=$1) OR "boundDeviceId"=$1)
      RETURNING id,"revokedAt"
    ), receipts AS (
      INSERT INTO device_credential_revocations ("tokenId","ownerId","actorId","revokedAt")
      SELECT id,$2,$2,"revokedAt" FROM changed WHERE "revokedAt" IS NOT NULL
      RETURNING "tokenId"
    ) SELECT id FROM changed`, [target, userId, Boolean(online), new Date(Date.now() + DEVICE_UNINSTALL_GRACE_MS)])
    await client.query(`UPDATE thread_checkout_attempts SET state='cancelled',settled_at=clock_timestamp()
      WHERE device_id=$1 AND owner_id=$2 AND state='pending'`, [target, userId])
    await client.query(`UPDATE agents SET "deviceId"=NULL,"updatedAt"=now() WHERE "deviceId"=$1 AND "userId"=$2`, [target, userId])
    await client.query(`UPDATE devices SET "removedAt"=now(),enabled=false,"updatedAt"=now() WHERE id=$1`, [target])
    await ownerListChanged(client, userId, ['thread_list', 'device_list'])
    await client.query('COMMIT')
    if (online) notifyDeviceWork(target)
    return { id: target, revokedTokens: online ? 0 : revoked.rowCount ?? 0, uninstall: online ? 'queued' : 'not_possible' }
  } catch (error) {
    await client.query('ROLLBACK')
    if (error instanceof DatabaseError && error.code === '55P03')
      throw new ActionFailureError('deviceHasActiveRuns', undefined, undefined, { cause: error })
    throw error
  } finally {
    client.release()
  }
}

import 'server-only'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { pool } from '@/lib/db'
import { connectForCommitEffects } from '@/lib/db/commit-effects'
import { workspaceDb } from '@/lib/workspace-db'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { requireWorkspace, WorkspaceError } from '@/lib/workspace-access'
import { ActionFailureError } from '@/lib/action-error'
import { deviceIsOnline } from '@/lib/device-presence'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { ownerListChanged } from '@/lib/live/lists'
import { stopRunsForPolicyChange } from '@/lib/run-policy-stop'
import {
  DEVICE_MIGRATION_CAPABILITY,
  deleteDeviceRepositoryInput,
  updateDevicePolicyInput,
  type DevicePolicyView,
} from './device-policy-contract'
import {
  assertDeviceOwner,
  listDeviceRepositories,
  normalizeRepositoryInput,
  parseDeviceUuid,
  patchDeviceRepository,
  upsertDeviceRepository,
  type DevicePolicyActor,
} from './device-repositories'

export {
  listDeviceRepositories,
  patchDeviceRepository,
  upsertDeviceRepository,
  type DevicePolicyActor,
}

type WorkspaceTx = Parameters<Parameters<typeof workspaceDb.transaction>[0]>[0]
interface WorkspacePolicyScope {
  ws: WorkspaceTx
  workspaceId: string
  role: 'admin' | 'member'
}

const LIVE_RUN_STATUSES = ['queued', 'preparing', 'running', 'paused', 'waiting_input', 'finishing'] as const
const RUNNING_AUTHORITY_STATUSES = ['preparing', 'running', 'paused', 'waiting_input', 'finishing'] as const

interface LockedDevicePolicyRow {
  id: string
  ownerId: string
  enabled: boolean
  computerUseEnabled: boolean
  maxConcurrentRuns: number
  computerUse: { installed?: boolean; version?: string | null } | null
  sessionOpenedAt: Date | null
  sessionClosedAt: Date | null
  activeRuns: number
}

function parseOptionalWorkspaceId(workspaceId: string | undefined | null): string | undefined {
  if (workspaceId === undefined || workspaceId === null || workspaceId === '') return undefined
  const parsed = z.uuid().safeParse(workspaceId)
  if (!parsed.success) throw new WorkspaceError('workspaceAccessDenied')
  return parsed.data
}

function toDevicePolicyView(row: LockedDevicePolicyRow): DevicePolicyView {
  const online = deviceIsOnline(row)
  const installed = Boolean(row.computerUse?.installed)
  const version = typeof row.computerUse?.version === 'string' ? row.computerUse.version : null
  return {
    deviceId: row.id,
    source: 'device',
    schedulingEnabled: row.enabled,
    computerUseEnabled: row.computerUseEnabled,
    scheduling: {
      enabled: row.enabled,
      maxConcurrentRuns: row.maxConcurrentRuns,
      activeRuns: row.activeRuns,
      availableSlots: row.enabled && online ? Math.max(0, row.maxConcurrentRuns - row.activeRuns) : 0,
    },
    computerUse: {
      enabled: row.computerUseEnabled,
      mode: row.computerUseEnabled ? 'allow' : 'deny',
      installed,
      version,
    },
    migration: DEVICE_MIGRATION_CAPABILITY,
  }
}

/**
 * Match Mikka's repo-wide WS -> APP lock order: when `workspaceId` is present,
 * open the outer `workspaceDb` transaction and verify membership + enterprise
 * principal before taking any `devices` lock on `pool`.
 */
async function withDevicePolicyWorkspaceScope<T>(
  actor: DevicePolicyActor,
  workspaceId: string | undefined,
  work: (scope: WorkspacePolicyScope | null) => Promise<T>,
): Promise<T> {
  if (actor.tokenWorkspaceId && (!workspaceId || actor.tokenWorkspaceId !== workspaceId)) {
    throw new WorkspaceError('workspaceAccessDenied')
  }
  if (!workspaceId) return work(null)
  return workspaceDb.transaction(async ws => {
    const { membership } = await requireWorkspace(ws, workspaceId, actor.userId, false, actor.principal)
    return work({ ws, workspaceId, role: membership.role as 'admin' | 'member' })
  })
}

async function assertLockedDevicePolicyAccess(
  actor: DevicePolicyActor,
  deviceOwnerId: string,
  deviceId: string,
  scope: WorkspacePolicyScope | null,
  appClient: { query: (sql: string, params?: unknown[]) => Promise<{ rowCount: number | null }> },
) {
  if (deviceOwnerId === actor.userId) return
  if (!scope || scope.role !== 'admin') throw new WorkspaceError('workspaceAccessDenied')
  const [ownerMembership] = await scope.ws
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(and(
      eq(workspaceMembers.workspaceId, scope.workspaceId),
      eq(workspaceMembers.userId, deviceOwnerId),
      eq(workspaceMembers.status, 'active'),
    ))
    .for('share')
  if (!ownerMembership) throw new WorkspaceError('workspaceAccessDenied')
  const binding = await appClient.query(
    `SELECT 1 FROM device_project_checkouts
       WHERE "deviceId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3
     UNION ALL
     SELECT 1 FROM thread_machines
       WHERE "deviceId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3
     UNION ALL
     SELECT 1 FROM cloud_machines
       WHERE "deviceId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3
     LIMIT 1`,
    [deviceId, deviceOwnerId, scope.workspaceId],
  )
  if (!binding.rowCount) throw new WorkspaceError('workspaceAccessDenied')
}

async function queryDevicePolicyRow(
  client: { query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> },
  deviceId: string,
  lockMode: 'SHARE' | 'UPDATE',
): Promise<LockedDevicePolicyRow | null> {
  const { rows: [row] } = await client.query<LockedDevicePolicyRow>(
    `SELECT d.id, d."ownerId", d.enabled, d."computerUseEnabled", d."maxConcurrentRuns",
       d."computerUse", d."sessionOpenedAt", d."sessionClosedAt",
       (SELECT count(*)::int FROM agent_runs r
         WHERE r."deviceId"=d.id AND r."userId"=d."ownerId"
           AND r.status = ANY($2::text[])) AS "activeRuns"
     FROM devices d
     WHERE d.id=$1 AND d."removedAt" IS NULL
     FOR ${lockMode} OF d`,
    [deviceId, [...LIVE_RUN_STATUSES]],
  )
  return row ?? null
}

/**
 * Read scheduling participation, binary computer-use policy and honest cross-device
 * migration capability for a device. Accessible to the device owner or an active
 * workspace admin of a workspace to which this device is bound.
 */
export async function readDevicePolicy(
  actor: DevicePolicyActor,
  rawDeviceId: string,
  rawWorkspaceId?: string | null,
): Promise<DevicePolicyView> {
  const deviceId = parseDeviceUuid(rawDeviceId)
  const workspaceId = parseOptionalWorkspaceId(rawWorkspaceId)
  return withDevicePolicyWorkspaceScope(actor, workspaceId, async scope => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const device = await queryDevicePolicyRow(client, deviceId, 'SHARE')
      if (!device) throw new ActionFailureError('deviceNotFound')
      await assertLockedDevicePolicyAccess(actor, device.ownerId, deviceId, scope, client)
      await client.query('COMMIT')
      return toDevicePolicyView(device)
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  })
}

/**
 * Update `schedulingEnabled` (`devices.enabled`) and/or `computerUseEnabled`
 * (`devices.computerUseEnabled`). Binary allow/deny only — no `ask` tier.
 */
export async function writeDevicePolicy(
  actor: DevicePolicyActor,
  rawDeviceId: string,
  rawInput: unknown,
  queryWorkspaceId?: string | null,
): Promise<DevicePolicyView> {
  const deviceId = parseDeviceUuid(rawDeviceId)
  const parsed = updateDevicePolicyInput.parse(rawInput)
  const queryWs = parseOptionalWorkspaceId(queryWorkspaceId)
  if (parsed.workspaceId && queryWs && parsed.workspaceId !== queryWs) {
    throw new WorkspaceError('workspaceAccessDenied')
  }
  const workspaceId = parsed.workspaceId ?? queryWs
  const updated = await withDevicePolicyWorkspaceScope(actor, workspaceId, async scope => {
    const client = await connectForCommitEffects(pool)
    try {
      await client.query('BEGIN')
      const current = await queryDevicePolicyRow(client, deviceId, 'UPDATE')
      if (!current) throw new ActionFailureError('deviceNotFound')
      await assertLockedDevicePolicyAccess(actor, current.ownerId, deviceId, scope, client)
      const nextScheduling = parsed.schedulingEnabled ?? current.enabled
      const nextComputerUse = parsed.computerUseEnabled ?? current.computerUseEnabled
      await client.query(
        `UPDATE devices
         SET enabled=$2, "computerUseEnabled"=$3, "updatedAt"=now()
         WHERE id=$1`,
        [deviceId, nextScheduling, nextComputerUse],
      )
      if (current.computerUseEnabled && !nextComputerUse) {
        const active = await client.query<{ id: string }>(
          `SELECT id FROM agent_runs
           WHERE "deviceId"=$1 AND "userId"=$2 AND "stopRequestedAt" IS NULL
             AND status = ANY($3::text[])`,
          [deviceId, current.ownerId, [...RUNNING_AUTHORITY_STATUSES]],
        )
        if (active.rows.length) {
          await stopRunsForPolicyChange(client, { kind: 'runs', runIds: active.rows.map(row => row.id) })
        }
      }
      await ownerListChanged(client, current.ownerId, ['thread_list', 'device_list'])
      const row = (await queryDevicePolicyRow(client, deviceId, 'SHARE'))!
      await client.query('COMMIT')
      return row
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  })
  notifyDeviceWork(deviceId)
  return toDevicePolicyView(updated)
}

export async function deleteDeviceRepository(
  actor: DevicePolicyActor,
  rawDeviceId: string,
  rawInput: unknown,
): Promise<{ deleted: true; id: string; repoKey: string }> {
  const deviceId = parseDeviceUuid(rawDeviceId)
  const parsed = deleteDeviceRepositoryInput.parse(rawInput)
  const lookupKey = parsed.id ? null : normalizeRepositoryInput(parsed.repoKey!).key
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    await assertDeviceOwner(client, actor, deviceId, 'UPDATE')
    const { rows: [existing] } = parsed.id
      ? await client.query<{ id: string; repoPath: string }>(
          `SELECT id, "repoPath" FROM device_repos
           WHERE id=$1 AND "deviceId"=$2 AND "userId"=$3
           FOR UPDATE`,
          [parsed.id, deviceId, actor.userId],
        )
      : await client.query<{ id: string; repoPath: string }>(
          `SELECT id, "repoPath" FROM device_repos
           WHERE "repoPath"=$1 AND "deviceId"=$2 AND "userId"=$3
           FOR UPDATE`,
          [lookupKey, deviceId, actor.userId],
        )
    if (!existing) throw new ActionFailureError('repoNotFound')
    const activeRuns = await client.query(
      `SELECT 1 FROM agent_runs
       WHERE "deviceRepoId"=$1 AND status = ANY($2::text[])
       UNION ALL
       SELECT 1 FROM thread_machines
       WHERE "repoId"=$1 AND state <> 'ended'
       LIMIT 1`,
      [existing.id, [...LIVE_RUN_STATUSES]],
    )
    if (activeRuns.rowCount) throw new ActionFailureError('deviceHasActiveRuns')
    await client.query(`UPDATE thread_machines SET "repoId"=NULL WHERE "repoId"=$1 AND state='ended'`, [existing.id])
    await client.query(`DELETE FROM device_repos WHERE id=$1 AND "deviceId"=$2 AND "userId"=$3`, [existing.id, deviceId, actor.userId])
    await ownerListChanged(client, actor.userId, ['device_list'])
    await client.query('COMMIT')
    return { deleted: true, id: existing.id, repoKey: existing.repoPath }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

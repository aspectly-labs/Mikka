import 'server-only'
import { sql } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import type { ThreadCheckoutCommand } from '@mikka/protocol/device'
import { ActionFailureError } from '../action-error'
import { assignedTaskWorker } from '../coordinator/task-worker'
import { afterDatabaseCommit } from '../db/commit-effects'
import { notifyDeviceWork } from '../device-gateway-notify'
import { AgentProfileError } from '../factory/agent-profile-definition'
import { FactoryError } from '../factory/contract'
import {
  environmentConfiguration,
  environmentRepositories,
  projectRepositoryKey,
  threadRepositories,
  type ThreadRepository,
} from '../project-resources/contracts'
import {
  environmentRepositoryRows,
  visibleEnvironment,
  withProjectResourceLease,
  type EnvironmentRow,
} from '../project-resources/environment-persistence'
import {
  readAuthorizedCheckoutAttempt,
  readPendingCheckoutCandidates,
  readPendingCheckoutWorkspaces,
} from '../tenant-data/thread-checkout'
import type { WorkspaceTransaction } from '../workspace-access'
import { foremanSettings, type ForemanSettings } from './foreman-input'

async function verifyCheckoutWorkspacePolicy(
  wsTx: WorkspaceTransaction,
  params: {
    ownerId: string
    workspaceId: string
    environmentId: string
    repositories: ThreadRepository[]
  },
): Promise<boolean> {
  const { rows: [env] } = await wsTx.execute<Pick<EnvironmentRow, 'configuration' | 'repositories'> & {
    mode: string | null
    allowed: string[] | null
  }>(sql`SELECT e.configuration, e.repositories, p.mode, p."repositoryKeys" AS allowed
    FROM workspace_environments e
    LEFT JOIN workspace_repository_policies p ON p."workspaceId" = e."workspaceId"
    WHERE e.id = ${params.environmentId} AND e."workspaceId" = ${params.workspaceId}
      AND e."archivedAt" IS NULL AND ${visibleEnvironment(params.ownerId)}`)
  if (!env) return false
  const config = environmentConfiguration.safeParse(env.configuration)
  if (!config.success) return false
  if (config.data.runtime !== 'any' && config.data.runtime !== 'local') return false
  if (!environmentRepositories.safeParse(env.repositories ?? []).success) return false
  const liveRows = environmentRepositoryRows({ configuration: config.data, repositories: env.repositories })
  const liveByKey = new Map(liveRows.map(repo => [repo.key, repo]))
  for (const { key, baseBranch } of params.repositories) {
    const live = liveByKey.get(key)
    if (!live || live.baseBranch !== baseBranch) return false
    if (env.mode === 'restricted' && !env.allowed?.includes(key)) return false
  }
  return true
}

/**
 * Resolves the owned, enabled local device that should pre-create worktrees
 * on the first send of a work thread. Returns null for cloud targets or when
 * no Worker is configured yet, so direct Foreman Q&A is never blocked and no
 * paid cloud machine is ever provisioned during pre-checkout.
 */
export async function resolveCheckoutDevice(
  client: PoolClient,
  scope: { ownerId: string; workspaceId: string; botId: string },
  settings: Pick<ForemanSettings, 'machine' | 'needsSpec' | 'repositories' | 'automation'>,
): Promise<string | null> {
  if (!settings.repositories?.length || settings.automation) return null
  let deviceId: string | null = null
  if (settings.machine) {
    if (settings.machine.kind !== 'device') return null
    deviceId = settings.machine.deviceId
  } else {
    try {
      const { worker } = await assignedTaskWorker(client, scope, settings.needsSpec ? 'spec' : 'execute')
      if (!worker || worker.machine.kind !== 'device') return null
      deviceId = worker.machine.deviceId
    } catch (error) {
      if (error instanceof AgentProfileError || error instanceof FactoryError) return null
      throw error
    }
  }
  if (!z.uuid().safeParse(deviceId).success) return null
  const { rows: [device] } = await client.query<{ id: string }>(
    `SELECT id FROM devices
     WHERE id=$1 AND "ownerId"=$2 AND kind='local' AND enabled AND "removedAt" IS NULL
     FOR SHARE`,
    [deviceId, scope.ownerId],
  )
  return device?.id ?? null
}

export async function enqueueThreadCheckout(
  client: Pick<PoolClient, 'query'>,
  params: {
    attemptId: string
    threadId: string
    ownerId: string
    workspaceId: string
    botId: string
    environmentId: string
    deviceId: string
    repositories: ThreadRepository[]
  },
) {
  if (!params.repositories.length) return
  await client.query(
    `INSERT INTO thread_checkout_attempts (
       attempt_id, thread_id, owner_id, workspace_id, bot_id, environment_id, device_id, repositories, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,clock_timestamp())`,
    [
      params.attemptId,
      params.threadId,
      params.ownerId,
      params.workspaceId,
      params.botId,
      params.environmentId,
      params.deviceId,
      JSON.stringify(params.repositories),
    ],
  )
}

/** Enqueues checkout for a newly spawned child work thread bound to a local worker device. */
export async function enqueueChildThreadCheckout(
  client: PoolClient,
  params: {
    attemptId: string
    threadId: string
    ownerId: string
    workspaceId: string
    botId: string
    environmentId: string
    workerDeviceId: string | null
    settings: unknown
  },
) {
  if (!params.workerDeviceId) return
  const parsed = foremanSettings.parse(params.settings)
  if (!parsed.repositories?.length) return
  const checkoutDeviceId = await resolveCheckoutDevice(
    client,
    { ownerId: params.ownerId, workspaceId: params.workspaceId, botId: params.botId },
    { ...parsed, machine: { kind: 'device', deviceId: params.workerDeviceId } },
  )
  if (!checkoutDeviceId) return
  await enqueueThreadCheckout(client, {
    attemptId: params.attemptId,
    threadId: params.threadId,
    ownerId: params.ownerId,
    workspaceId: params.workspaceId,
    botId: params.botId,
    environmentId: params.environmentId,
    deviceId: checkoutDeviceId,
    repositories: parsed.repositories,
  })
  afterDatabaseCommit(client, 'checkout:' + checkoutDeviceId, () => notifyDeviceWork(checkoutDeviceId))
}

/** True when a settled `'ready'` first-send checkout on this device covers every required repository key. */
export async function isThreadCheckoutReady(
  client: Pick<PoolClient, 'query'>,
  params: { threadId: string; deviceId: string; ownerId: string; requiredKeys: ReadonlySet<string> },
): Promise<boolean> {
  if (!params.requiredKeys.size) return false
  const { rows: [ready] } = await client.query<{ repositories: unknown }>(
    `SELECT repositories FROM thread_checkout_attempts
     WHERE thread_id=$1 AND device_id=$2 AND owner_id=$3 AND state='ready'
     ORDER BY settled_at DESC LIMIT 1`,
    [params.threadId, params.deviceId, params.ownerId],
  )
  const parsed = ready ? threadRepositories.safeParse(ready.repositories) : null
  if (!parsed?.success) return false
  const covered = new Set(parsed.data.map(item => item.key))
  return [...params.requiredKeys].every(key => covered.has(key))
}

async function settlePendingAttempt(
  dbPool: Pool,
  params: { attemptId: string; deviceId: string; ownerId: string; state: 'failed' | 'cancelled' },
) {
  await dbPool.query(
    `UPDATE thread_checkout_attempts
     SET state=$4, settled_at=clock_timestamp()
     WHERE attempt_id=$1 AND device_id=$2 AND owner_id=$3 AND state='pending'`,
    [params.attemptId, params.deviceId, params.ownerId, params.state],
  )
}

/**
 * Reads the oldest eligible pending first-send checkout for this local device.
 * Iterates workspaces independently so one revoked workspace never blocks
 * another workspace sharing the same device. Never contacts GitHub on read.
 */
export async function readPendingThreadCheckout(
  dbPool: Pool,
  actor: { ownerId: string; deviceId: string },
): Promise<ThreadCheckoutCommand | null> {
  if (!z.uuid().safeParse(actor.deviceId).success) return null
  const workspaces = await readPendingCheckoutWorkspaces(dbPool, actor)
  for (const { workspaceId } of workspaces) {
    try {
      const command = await withProjectResourceLease(actor.ownerId, workspaceId, async wsTx => {
        const candidates = await readPendingCheckoutCandidates(dbPool, { ...actor, workspaceId })
        for (const candidate of candidates) {
          if (!candidate.threadLive || candidate.hasConflictingRun) {
            await settlePendingAttempt(dbPool, {
              attemptId: candidate.attemptId,
              deviceId: actor.deviceId,
              ownerId: actor.ownerId,
              state: 'cancelled',
            })
            continue
          }
          const parsed = threadRepositories.safeParse(candidate.repositories)
          if (!parsed.success || !parsed.data.length) {
            await settlePendingAttempt(dbPool, {
              attemptId: candidate.attemptId,
              deviceId: actor.deviceId,
              ownerId: actor.ownerId,
              state: 'failed',
            })
            continue
          }
          const allowed = await verifyCheckoutWorkspacePolicy(wsTx, {
            ownerId: actor.ownerId,
            workspaceId,
            environmentId: candidate.environmentId,
            repositories: parsed.data,
          })
          if (!allowed) {
            await settlePendingAttempt(dbPool, {
              attemptId: candidate.attemptId,
              deviceId: actor.deviceId,
              ownerId: actor.ownerId,
              state: 'failed',
            })
            continue
          }
          return {
            attemptId: candidate.attemptId,
            threadId: candidate.threadId,
            repositories: parsed.data,
          } satisfies ThreadCheckoutCommand
        }
        return null
      })
      if (command) return command
    } catch (error) {
      // A revoked workspace membership must never block another workspace sharing this device.
      if (!(error instanceof ActionFailureError && error.code === 'workspaceAccessDenied')) throw error
    }
  }
  return null
}

/**
 * Records a daemon's checkout receipt idempotently. When more pending checkouts
 * remain queued on the same device, pushes another device work signal immediately
 * so parallel checkouts drain without polling.
 */
export async function ackThreadCheckout(
  dbPool: Pool,
  params: { ownerId: string; deviceId: string; attemptId: string; state: 'ready' | 'failed' },
): Promise<{ updated: boolean; hasMorePending: boolean }> {
  if (!z.uuid().safeParse(params.attemptId).success || !z.uuid().safeParse(params.deviceId).success) {
    return { updated: false, hasMorePending: false }
  }
  const { rows: [result] } = await dbPool.query<{ updated: boolean; hasMorePending: boolean }>(
    `WITH settled AS (
       UPDATE thread_checkout_attempts
       SET state=$4, settled_at=clock_timestamp()
       WHERE attempt_id=$1 AND device_id=$2 AND owner_id=$3 AND state='pending'
       RETURNING attempt_id
     )
     SELECT
       EXISTS (SELECT 1 FROM settled) AS updated,
       EXISTS (
         SELECT 1 FROM thread_checkout_attempts c
         JOIN devices d ON d.id=c.device_id AND d."ownerId"=c.owner_id
           AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
         WHERE c.device_id=$2 AND c.owner_id=$3 AND c.state='pending'
           AND c.attempt_id<>$1
       ) AS "hasMorePending"`,
    [params.attemptId, params.deviceId, params.ownerId, params.state],
  )
  const updated = Boolean(result?.updated)
  const hasMorePending = Boolean(result?.hasMorePending)
  if (updated && hasMorePending) notifyDeviceWork(params.deviceId)
  return { updated, hasMorePending }
}

/**
 * Authorizes a repository read token strictly for a live pending checkout attempt.
 * Re-verifies device, thread, bot, absence of conflicting runs, explicit repository
 * membership, and live workspace/environment/branch/policy authorization.
 */
export async function authorizeThreadCheckoutRepository(
  dbPool: Pool,
  params: { ownerId: string; deviceId: string; attemptId: string; key: string },
): Promise<boolean> {
  if (!z.uuid().safeParse(params.deviceId).success || !z.uuid().safeParse(params.attemptId).success) return false
  const parsedKey = projectRepositoryKey.safeParse(params.key)
  if (!parsedKey.success || parsedKey.data !== params.key || !params.key.startsWith('v2/github.com/')) return false
  const { rows: [hint] } = await dbPool.query<{ workspaceId: string }>(
    `SELECT workspace_id AS "workspaceId"
     FROM thread_checkout_attempts
     WHERE attempt_id=$1 AND device_id=$2 AND owner_id=$3 AND state='pending'`,
    [params.attemptId, params.deviceId, params.ownerId],
  )
  if (!hint) return false
  try {
    return await withProjectResourceLease(params.ownerId, hint.workspaceId, async wsTx => {
      const row = await readAuthorizedCheckoutAttempt(dbPool, {
        ownerId: params.ownerId,
        deviceId: params.deviceId,
        attemptId: params.attemptId,
        workspaceId: hint.workspaceId,
      })
      if (!row) return false
      const parsed = threadRepositories.safeParse(row.repositories)
      if (!parsed.success || !parsed.data.some(repo => repo.key === params.key)) return false
      return verifyCheckoutWorkspacePolicy(wsTx, {
        ownerId: params.ownerId,
        workspaceId: hint.workspaceId,
        environmentId: row.environmentId,
        repositories: parsed.data,
      })
    })
  } catch (error) {
    if (error instanceof ActionFailureError) return false
    throw error
  }
}

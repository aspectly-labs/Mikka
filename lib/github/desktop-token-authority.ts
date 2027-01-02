import 'server-only'
import { startupRepositories } from '@/lib/project-resources/startup-repositories'
import { pool } from '@/lib/db'
import { authenticateDevice, tokenActsAsDevice } from '@/lib/device-link'
import type { RunGitHubScope } from './run-token-exchange'
import { z } from 'zod'

/**
 * A Bot's cloud desktop asks with its own worker device credential, scoped to
 * that desktop. It reaches only the desktop owner's GitHub credential: the
 * owner of the machine and of the Bot desktop it serves, who is also the
 * device credential's own person. `runId` names the desktop's device here.
 */
export async function authorizeDesktopGitHubToken(request: Request, deviceId: string): Promise<RunGitHubScope | null> {
  const caller = await authenticateDevice(request)
  if (!caller?.scopeDeviceId || !caller.scopeWorkspaceId || caller.scopeDeviceId !== deviceId) return null
  const { rowCount } = await pool.query(`SELECT 1 FROM cloud_machines m
    JOIN devices d ON d.id=m."deviceId"
    JOIN bot_desktops b ON b."workspaceId"=m."workspaceId" AND b."ownerId"=m."ownerId"
    WHERE m."deviceId"=$1 AND m."workspaceId"=$2 AND m."ownerId"=$3 AND m.state='running'
      AND d."ownerId"=$3 AND d.kind='cloud' AND d."removedAt" IS NULL LIMIT 1`, [deviceId, caller.scopeWorkspaceId, caller.userId])
  return rowCount ? { runId: deviceId, userId: caller.userId } : null
}

/** Natural-expiry refresh for the task machine. The device credential and
 * live run determine the owner; no model-provided owner or repository does. */
export async function authorizeDeviceRunGitHubToken(request: Request, deviceId: string, runId: string): Promise<RunGitHubScope | null> {
  if (!z.uuid().safeParse(deviceId).success || !z.uuid().safeParse(runId).success) return null
  const caller = await authenticateDevice(request)
  if (!caller || (caller.scopeDeviceId && caller.scopeDeviceId !== deviceId)) return null
  const { rows: [run] } = await pool.query<{ remoteKey: string | null }>(`SELECT repo."repoPath" AS "remoteKey" FROM agent_runs r
    JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId" AND d.enabled AND d."removedAt" IS NULL
    LEFT JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=d.id
    WHERE r.id=$1 AND r."deviceId"=$2 AND r."userId"=$3
      AND (d.kind='local' OR (d.kind='cloud' AND $4::uuid=d.id))
      AND r.status IN ('preparing','running','paused','waiting_input') AND r."stopRequestedAt" IS NULL AND r."leaseExpiresAt">now()`,
  [runId, deviceId, caller.userId, caller.scopeDeviceId ?? null])
  return run ? { runId, userId: caller.userId, ...(run.remoteKey?.startsWith('v2/github.com/') ? { remoteKey: run.remoteKey } : {}) } : null
}

/** A sibling checkout is independently authorized, before and after obtaining
 * the read credential. The live run owns the immutable environment selection. */
export async function authorizeEnvironmentRepositoryToken(request: Request, deviceId: string, runId: string, key: string) {
  const primary = await authorizeDeviceRunGitHubToken(request, deviceId, runId)
  if (!primary || !key.startsWith('v2/github.com/')) return null
  const { readDeviceRunScopeForToken } = await import('@/lib/tenant-data/thread-checkout')
  const run = await readDeviceRunScopeForToken(pool, { runId, userId: primary.userId, deviceId })
  if (!run || !startupRepositories(run.agentDefinition?.projectExecution?.environment, primary.remoteKey ?? null).some(repo => repo.key === key)) return null
  const { withRunProjectResources } = await import('@/lib/project-resources/run-lease')
  return withRunProjectResources(pool, run, async () => ({ ...primary, remoteKey: key }))
}

/** First-send local thread checkout token authorization. Strictly distinct from
 * execution authority: requires a paired local credential, pending checkout
 * attempt, explicit repository membership, and live workspace policy. */
export async function authorizeThreadCheckoutRepositoryToken(
  request: Request,
  deviceId: string,
  attemptId: string,
  key: string,
): Promise<RunGitHubScope | null> {
  if (!z.uuid().safeParse(deviceId).success || !z.uuid().safeParse(attemptId).success) return null
  const caller = await authenticateDevice(request)
  if (!caller || caller.scopeDeviceId || caller.removingDeviceId) return null
  if (!await tokenActsAsDevice(caller, deviceId)) return null
  const { authorizeThreadCheckoutRepository } = await import('@/lib/threads/thread-checkout')
  const allowed = await authorizeThreadCheckoutRepository(pool, {
    ownerId: caller.userId,
    deviceId,
    attemptId,
    key,
  })
  return allowed ? { runId: attemptId, userId: caller.userId, remoteKey: key } : null
}

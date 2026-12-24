import 'server-only'
import { and, eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { agentRuns, deviceRepos, devices } from '@/lib/db/schema'
import { verifyRunToken, workerRun } from '@/lib/mcp/worker'
import { standaloneGitHubReadOnly, type RunGitHubScope } from './run-token-exchange'

const LIVE = ['preparing', 'running']

/**
 * A live run of this person, on their own enabled device, holding its lease:
 * its run token may fetch the person's own GitHub credential (decision
 * 2026-11-02-1600). Read-only Work Threads only receive repository checkout
 * authority. The request does not choose the person, scope, or repository.
 */
export async function authorizeRunGitHubToken(request: Request): Promise<RunGitHubScope | null> {
  const bearer = /^Bearer (mkw_[A-Za-z0-9_-]+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
  const auth = await verifyRunToken(request, bearer)
  if (!auth) return null
  const worker = workerRun(auth)
  const [row] = await db.select({ run: agentRuns, device: devices, repoPath: deviceRepos.repoPath, repoUserId: deviceRepos.userId })
    .from(agentRuns)
    .innerJoin(devices, eq(devices.id, agentRuns.deviceId))
    .leftJoin(deviceRepos, eq(deviceRepos.id, agentRuns.deviceRepoId))
    .where(and(eq(agentRuns.id, worker.id), eq(agentRuns.userId, worker.userId))).limit(1)
  if (!row) return null
  const { run, device } = row
  if (run.userId !== worker.userId || !LIVE.includes(run.status) || run.stopRequestedAt || !run.leaseExpiresAt || run.leaseExpiresAt.getTime() <= Date.now() ||
    !device.enabled || device.ownerId !== worker.userId) return null
  const remoteKey = row.repoUserId === worker.userId && row.repoPath?.startsWith('v2/github.com/') ? row.repoPath : undefined
  const readOnly = standaloneGitHubReadOnly(run)
  if (readOnly && !remoteKey) return null
  return { runId: run.id, userId: worker.userId, ...(remoteKey ? { remoteKey } : {}), ...(readOnly ? { readOnly:true as const } : {}) }
}

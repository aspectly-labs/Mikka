import 'server-only'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { db, withDatabaseClient } from '@/lib/db'
import { afterCommit } from './db/commit-effects'
import { agentRuns, agents, bots, deviceRepos, devices } from './db/schema'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { rebindExecutionDevice } from '@/lib/execution-identity'
import { isReadOnlyForHuman } from './issue-threads'
import { taskThreadRunPredicate } from './task-thread-run'

type Move = { ownerId: string; latest: string; runIds: string[] }

type MoveRun = Pick<typeof agentRuns.$inferSelect,
  'id' | 'userId' | 'workspaceId' | 'botId' | 'deviceId' | 'agentDefinition' | 'kind' | 'threadRelation' | 'status'> & {
  harness: string; remoteUrl: string | null; taskThread: boolean; busy: boolean
}

async function resolveMoveTarget(client: PoolClient, source: MoveRun, runIds: string[], target: string, queued: boolean) {
  const tx = drizzle(client)
  const { userId, botId, workspaceId, harness } = source
  if (target === 'cloud') {
    if (queued) return null
    const { rows: [runtime] } = await tx.execute<{ workspaceId: string; agentId: string; deviceId: string }>(sql`
      SELECT b."workspaceId", r."agentId", d.id AS "deviceId" FROM ${bots} b
        JOIN bot_cloud_runtimes r ON r."botId"=b.id AND r."ownerId"=b."ownerId" AND r."workspaceId"=b."workspaceId" AND r.harness=${harness}
        JOIN ${agents} a ON a.id=r."agentId" AND a."userId"=b."ownerId" AND a.harness=r.harness
        JOIN ${devices} d ON d.id=a."deviceId" AND d."ownerId"=b."ownerId" AND d.kind='cloud' AND d.enabled=true AND d."removedAt" IS NULL
      WHERE b.id=${botId} AND b."ownerId"=${userId} AND b."workspaceId"=${workspaceId} AND b."archivedAt" IS NULL`)
    return runtime ?? null
  }
  const { rows: [device] } = await tx.execute<{ deviceId: string; agentId: string | null }>(sql`
    SELECT d.id AS "deviceId", a.id AS "agentId" FROM ${devices} d
      LEFT JOIN ${agents} a ON NOT ${queued} AND a."deviceId"=d.id AND a."userId"=d."ownerId" AND a.harness=${harness}
    WHERE d.id=${target} AND d."ownerId"=${userId} AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
      AND (${queued} OR a.id IS NOT NULL)
    ORDER BY (SELECT MAX(r."createdAt") FROM ${agentRuns} r WHERE r."agentId"=a.id AND r.id=ANY(${sql.param(runIds)}::uuid[])) DESC NULLS LAST, a.id
    LIMIT 1`)
  return device ? { ...device, workspaceId: null } : null
}

/** The owner has fenced dispatch and locked every attempt against device claims.
 * Reuse that exact set throughout the move, including execution and cloud bindings. */
export async function moveLockedThread(client: PoolClient, thread: Move, target: string) {
  const { ownerId, latest, runIds } = thread
  const tx = drizzle(client)
  const ids = sql`${sql.param(runIds)}::uuid[]`
  const { rows } = await tx.execute<MoveRun>(sql`
    SELECT r.id,r."userId",r."workspaceId",r."botId",r."deviceId",r."agentDefinition",r.kind,r."threadRelation",r.status,
      coalesce(r."agentDefinition"->>'harness',a.harness) AS harness,repo."remoteUrl",
      (${sql.raw(taskThreadRunPredicate('r'))}) AS "taskThread",
      ((r.status='queued' AND b."runId" IS NOT NULL) OR
        (r.status IN ('queued','preparing','running','waiting_input','finishing')
          AND COALESCE(m.state,'running') IN ('online','running','starting','restore')
          AND (m."runId" IS NOT NULL OR r.status <> 'queued'))) AS busy
    FROM ${agentRuns} r JOIN ${agents} a ON a.id=r."agentId" AND a."userId"=r."userId"
      LEFT JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId"
      LEFT JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
      LEFT JOIN ${deviceRepos} repo ON r.id=${latest} AND repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=r."deviceId"
    WHERE r.id=ANY(${ids}) ORDER BY r.id`)
  if (rows.length !== runIds.length || rows.some(row => row.busy || !row.taskThread || isReadOnlyForHuman(row))) return null
  const source = rows.find(row => row.id === latest)
  if (!source?.remoteUrl) return null
  const resolved = await resolveMoveTarget(client, source, runIds, target, rows.some(row => row.status === 'queued'))
  if (!resolved) return null
  const { deviceId, agentId, workspaceId } = resolved
  const targetRepo = await ensureDeviceRepository(ownerId, deviceId, source.remoteUrl, client)
  for (const row of rows) {
    const rebound = await rebindExecutionDevice(client, row, deviceId)
    if (rebound) await withDatabaseClient(client, () => db.update(agentRuns).set({ agentDefinition: rebound }).where(eq(agentRuns.id, row.id)))
  }
  await tx.execute(sql`UPDATE ${agentRuns} SET "deviceId"=${deviceId},"deviceRepoId"=${targetRepo.id},"machineAuthority"=${target === 'cloud'}
    WHERE id=ANY(${ids})`)
  if (agentId) await tx.execute(sql`UPDATE ${agentRuns} SET "agentId"=${agentId} WHERE id=${latest}`)
  if (workspaceId) {
    await tx.execute(sql`INSERT INTO computer_run_bindings ("runId","workspaceId","ownerId","botId")
      VALUES (${latest},${workspaceId},${ownerId},${source.botId})
      ON CONFLICT DO NOTHING`)
  } else {
    await tx.execute(sql`DELETE FROM computer_run_bindings WHERE "runId"=ANY(${ids}) AND "ownerId"=${ownerId}`)
    afterCommit(client, 'device-work:' + deviceId, () => notifyDeviceWork(deviceId))
  }
  return true
}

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

type Move = { ownerId: string; root: string; runIds: string[]; source: { botId: string | null } }

async function resolveMoveTarget(client: PoolClient, { ownerId, source, runIds }: Move, target: string, queued: boolean) {
  const tx = drizzle(client)
  const latest = runIds.at(-1)!
  if (target === 'cloud') {
    if (queued || !source.botId) return null
    const { rows: [runtime] } = await tx.execute<{ workspaceId: string; agentId: string; deviceId: string }>(sql`
      SELECT b."workspaceId", r."agentId", d.id AS "deviceId" FROM ${agentRuns} s
        JOIN ${agents} sa ON sa.id=s."agentId"
        JOIN ${bots} b ON b.id=s."botId" AND b."ownerId"=s."userId" AND b."archivedAt" IS NULL
        JOIN bot_cloud_runtimes r ON r."botId"=b.id AND r."ownerId"=b."ownerId" AND r."workspaceId"=b."workspaceId"
          AND r.harness=coalesce(s."agentDefinition"->>'harness', sa."harness")
        JOIN ${agents} a ON a.id=r."agentId" AND a."userId"=b."ownerId" AND a.harness=r.harness
        JOIN ${devices} d ON d.id=a."deviceId" AND d."ownerId"=b."ownerId" AND d.kind='cloud' AND d.enabled=true AND d."removedAt" IS NULL
      WHERE s.id=ANY(${sql.param(runIds)}::uuid[]) ORDER BY array_position(${sql.param(runIds)}::uuid[],s.id) DESC LIMIT 1`)
    return runtime ?? null
  }
  const { rows: [device] } = await tx.execute(sql`SELECT id FROM ${devices}
    WHERE id=${target} AND "ownerId"=${ownerId} AND kind='local' AND enabled AND "removedAt" IS NULL`)
  if (!device) return null
  if (queued) return { deviceId: target, agentId: null, workspaceId: null }
  const { rows: [agent] } = await tx.execute<{ id: string }>(sql`
    SELECT a.id FROM ${agents} a
    WHERE a."userId"=${ownerId} AND a."deviceId"=${target}
      AND a.harness=(SELECT coalesce(s."agentDefinition"->>'harness', sa."harness")
          FROM ${agentRuns} s JOIN ${agents} sa ON sa.id=s."agentId" WHERE s.id=${latest})
    ORDER BY (SELECT MAX(r."createdAt") FROM ${agentRuns} r WHERE r."agentId"=a.id AND r.id=ANY(${sql.param(runIds)}::uuid[])) DESC NULLS LAST, a.id
    LIMIT 1`)
  return agent ? { deviceId: target, agentId: agent.id, workspaceId: null } : null
}

/** The owner has fenced dispatch and locked every attempt against device claims.
 * Reuse that exact set throughout the move, including execution and cloud bindings. */
export async function moveLockedThread(client: PoolClient, thread: Move, target: string) {
  const { ownerId, root, runIds } = thread
  const tx = drizzle(client)
  const ids = sql`${sql.param(runIds)}::uuid[]`
  const { rows: [busy] } = await tx.execute(sql`
    SELECT 1 FROM ${agentRuns} r LEFT JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId"
    WHERE r.id=ANY(${ids}) AND r.status IN ('queued','preparing','running','waiting_input','finishing')
      AND COALESCE(m.state,'running') IN ('online','running','starting','restore')
      AND (m."runId" IS NOT NULL OR r.status <> 'queued') LIMIT 1`)
  if (busy) return null
  const { rows: [repo] } = await tx.execute<{ remoteUrl: string | null }>(sql`
    SELECT repo."remoteUrl" FROM ${agentRuns} r JOIN ${deviceRepos} repo ON repo.id=r."deviceRepoId"
    WHERE r.id=${root} AND repo."userId"=${ownerId}`)
  if (!repo?.remoteUrl) return null
  const { rows: [queued] } = await tx.execute(sql`
    SELECT bool_or(b."runId" IS NOT NULL) AS "cloudBound" FROM ${agentRuns} q
    LEFT JOIN computer_run_bindings b ON b."runId"=q.id AND b."ownerId"=q."userId"
    WHERE q.id=ANY(${ids}) AND q.status='queued' HAVING count(*)>0`)
  if (queued?.cloudBound) return null
  const resolved = await resolveMoveTarget(client, thread, target, Boolean(queued))
  if (!resolved) return null
  const { deviceId, agentId, workspaceId } = resolved
  const targetRepo = await ensureDeviceRepository(ownerId, deviceId, repo.remoteUrl, client)
  const { rows } = await tx.execute<Pick<typeof agentRuns.$inferSelect, 'id' | 'userId' | 'botId' | 'deviceId' | 'agentDefinition'>>(sql`
    SELECT id,"userId","botId","deviceId","agentDefinition" FROM ${agentRuns} WHERE id=ANY(${ids}) ORDER BY id`)
  for (const row of rows) {
    const rebound = await rebindExecutionDevice(client, row, deviceId)
    if (rebound) await withDatabaseClient(client, () => db.update(agentRuns).set({ agentDefinition: rebound }).where(eq(agentRuns.id, row.id)))
  }
  const latest = runIds.at(-1)!
  await tx.execute(sql`UPDATE ${agentRuns} SET "deviceId"=${deviceId},"deviceRepoId"=${targetRepo.id},"machineAuthority"=${target === 'cloud'}
    WHERE id=ANY(${ids})`)
  if (agentId) await tx.execute(sql`UPDATE ${agentRuns} SET "agentId"=${agentId} WHERE id=${latest}`)
  if (workspaceId) {
    await tx.execute(sql`INSERT INTO computer_run_bindings ("runId","workspaceId","ownerId","botId")
      SELECT id,${workspaceId},${ownerId},"botId" FROM ${agentRuns} WHERE id=${latest} AND "botId" IS NOT NULL
      ON CONFLICT DO NOTHING`)
  } else {
    await tx.execute(sql`DELETE FROM computer_run_bindings WHERE "runId"=ANY(${ids}) AND "ownerId"=${ownerId}`)
    afterCommit(client, 'device-work:' + deviceId, () => notifyDeviceWork(deviceId))
  }
  return true
}

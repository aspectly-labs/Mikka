import 'server-only'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { db, pool, withDatabaseClient } from '@/lib/db'
import { agentRuns, agents, bots, deviceRepos, devices } from './db/schema'
import { threadHistorySql } from './threads/history-sql'
import { runListChanged } from '@/lib/live/lists'
import { runChanged } from '@/lib/live/panels'
import { notifyDeviceWork } from '@/lib/device-gateway-notify'
import { ensureDeviceRepository } from '@/lib/device-repositories'
import { rebindExecutionDevice, ExecutionIdentityError } from '@/lib/execution-identity'

type Run = Record<string, any>

const chainCte = (rootId: string) => sql`WITH chain AS (
  SELECT members.id FROM ${agentRuns} root
  CROSS JOIN LATERAL (${sql.raw(threadHistorySql)} SELECT DISTINCT id FROM history) members
  WHERE root.id=${rootId}
)`

async function resolveMoveTarget(
  client: PoolClient,
  userId: string,
  source: Run,
  root: string,
  targetDeviceId: string | 'cloud',
  hasQueued: boolean,
  isValidId: (value: unknown) => value is string,
): Promise<{ deviceId: string; deviceAgentId: string | null; cloudRuntime: { workspaceId: string; agentId: string } | null } | null> {
  const tx = drizzle(client)
  if (targetDeviceId === 'cloud') {
    if (!source.botId) return null
    const { rows: [runtime] } = await tx.execute<{ workspaceId: string; agentId: string; deviceId: string }>(sql`
      ${chainCte(root)} SELECT b."workspaceId", r."agentId", d.id AS "deviceId" FROM ${agentRuns} s
        JOIN ${agents} sa ON sa.id=s."agentId"
        JOIN ${bots} b ON b.id=s."botId" AND b."ownerId"=s."userId" AND b."archivedAt" IS NULL
        JOIN bot_cloud_runtimes r ON r."botId"=b.id AND r."ownerId"=b."ownerId" AND r."workspaceId"=b."workspaceId"
          AND r.harness=coalesce(s."agentDefinition"->>'harness', sa."harness")
        JOIN ${agents} a ON a.id=r."agentId" AND a."userId"=b."ownerId" AND a.harness=r.harness
        JOIN ${devices} d ON d.id=a."deviceId" AND d."ownerId"=b."ownerId" AND d.kind='cloud' AND d.enabled=true AND d."removedAt" IS NULL
      WHERE s.id IN (SELECT id FROM chain) ORDER BY s."createdAt" DESC LIMIT 1`)
    return runtime ? { deviceId: runtime.deviceId, deviceAgentId: null, cloudRuntime: runtime } : null
  }
  if (!isValidId(targetDeviceId)) return null
  const { rows: [device] } = await tx.execute<{ id: string }>(sql`SELECT id FROM ${devices} WHERE id=${targetDeviceId} AND "ownerId"=${userId}`)
  if (!device) return null
  if (hasQueued) return { deviceId: targetDeviceId, deviceAgentId: null, cloudRuntime: null }
  const { rows: [agent] } = await tx.execute<{ id: string }>(sql`
    ${chainCte(root)} SELECT a.id FROM ${agents} a
    WHERE a."userId"=${userId} AND a."deviceId"=${targetDeviceId}
      AND a.harness=(SELECT coalesce(s."agentDefinition"->>'harness', sa."harness")
          FROM ${agentRuns} s JOIN ${agents} sa ON sa.id=s."agentId"
          WHERE s.id IN (SELECT id FROM chain) ORDER BY s."createdAt" DESC LIMIT 1)
    ORDER BY (SELECT MAX(r."createdAt") FROM ${agentRuns} r WHERE r."agentId"=a.id AND r.id IN (SELECT id FROM chain)) DESC NULLS LAST
    LIMIT 1`)
  return agent ? { deviceId: targetDeviceId, deviceAgentId: agent.id, cloudRuntime: null } : null
}

/** Move a verified owned thread root between cloud and one of the owner's devices. */
export async function moveThreadRoot(
  userId: string,
  source: Run,
  root: string,
  target: { deviceId: string | 'cloud' },
  isValidId: (value: unknown) => value is string,
): Promise<boolean | null> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const tx = drizzle(client)
    // Lock the chain's claimable rows first so a device claim in flight serializes with the move.
    await tx.execute(sql`${chainCte(root)} SELECT 1 FROM ${agentRuns} WHERE id IN (SELECT id FROM chain) AND status='queued' FOR UPDATE`)
    const { rows: [busy] } = await tx.execute(sql`
      ${chainCte(root)} SELECT 1 FROM ${agentRuns} r LEFT JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId"
      WHERE r.id IN (SELECT id FROM chain) AND r.status IN ('queued','preparing','running','waiting_input','finishing')
        AND COALESCE(m.state,'running') IN ('online','running','starting','restore')
        AND (m."runId" IS NOT NULL OR r.status <> 'queued') LIMIT 1`)
    if (busy) { await client.query('ROLLBACK'); return null }
    const { rows: [repo] } = await tx.execute<{ remoteUrl: string | null }>(sql`
      SELECT repo."remoteUrl" FROM ${agentRuns} r JOIN ${deviceRepos} repo ON repo.id=r."deviceRepoId"
      WHERE r.id=${root} AND repo."userId"=${userId}`)
    if (!repo?.remoteUrl) { await client.query('ROLLBACK'); return null }
    const { rows: [queued] } = await tx.execute<{ cloudBound: number | null }>(sql`
      ${chainCte(root)} SELECT (SELECT 1 FROM ${agentRuns} q JOIN computer_run_bindings b ON b."runId"=q.id AND b."ownerId"=q."userId"
        WHERE q.id IN (SELECT id FROM chain) AND q.status='queued') AS "cloudBound"
      FROM ${agentRuns} WHERE id IN (SELECT id FROM chain) AND status='queued' LIMIT 1`)
    if (queued && (target.deviceId === 'cloud' || queued.cloudBound)) { await client.query('ROLLBACK'); return null }
    const resolved = await resolveMoveTarget(client, userId, source, root, target.deviceId, Boolean(queued), isValidId)
    if (!resolved) { await client.query('ROLLBACK'); return null }
    const targetRepo = await ensureDeviceRepository(userId, resolved.deviceId, repo.remoteUrl, client)
    const { rows: chainRuns } = await tx.execute<{
      id: string; userId: string; botId: string | null; deviceId: string | null
      agentDefinition: typeof agentRuns.$inferSelect['agentDefinition']
    }>(sql`${chainCte(root)} SELECT id,"userId","botId","deviceId","agentDefinition" FROM ${agentRuns} WHERE id IN (SELECT id FROM chain)`)
    for (const row of chainRuns) {
      let rebound
      try { rebound = await rebindExecutionDevice(client, row, resolved.deviceId) } catch (error) {
        if (error instanceof ExecutionIdentityError) { await client.query('ROLLBACK'); return null }
        throw error
      }
      if (rebound) {
        await withDatabaseClient(client, () => db.update(agentRuns).set({ agentDefinition: rebound }).where(eq(agentRuns.id, row.id)))
      }
    }
    await tx.execute(sql`
      ${chainCte(root)} UPDATE ${agentRuns} SET "deviceId"=${resolved.deviceId},"deviceRepoId"=${targetRepo.id},"machineAuthority"=${target.deviceId === 'cloud'}
      WHERE id IN (SELECT id FROM chain)`)
    const latestAgentId = target.deviceId === 'cloud' ? resolved.cloudRuntime?.agentId : resolved.deviceAgentId
    if (latestAgentId) {
      await tx.execute(sql`
        ${chainCte(root)} UPDATE ${agentRuns} SET "agentId"=${latestAgentId}
        WHERE id=(SELECT r.id FROM ${agentRuns} r WHERE r.id IN (SELECT id FROM chain) ORDER BY r."createdAt" DESC LIMIT 1)`)
    }
    if (target.deviceId === 'cloud' && resolved.cloudRuntime) {
      await tx.execute(sql`
        ${chainCte(root)} INSERT INTO computer_run_bindings ("runId","workspaceId","ownerId","botId")
        SELECT id,${resolved.cloudRuntime.workspaceId},${userId},"botId" FROM ${agentRuns}
        WHERE id=(SELECT r.id FROM ${agentRuns} r WHERE r.id IN (SELECT id FROM chain) ORDER BY r."createdAt" DESC LIMIT 1) AND "botId" IS NOT NULL
        ON CONFLICT DO NOTHING`)
    } else if (target.deviceId !== 'cloud') {
      await tx.execute(sql`${chainCte(root)} DELETE FROM computer_run_bindings WHERE "runId" IN (SELECT id FROM chain) AND "ownerId"=${userId}`)
    }
    await client.query('COMMIT')
    if (target.deviceId !== 'cloud') notifyDeviceWork(resolved.deviceId)
  } catch (error) {
    // boundary-fallback: preserve primary move error if PostgreSQL connection already closed before ROLLBACK
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
  await runListChanged(pool, root)
  await runChanged(pool, root)
  return true
}

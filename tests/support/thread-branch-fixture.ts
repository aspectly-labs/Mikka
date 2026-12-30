import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns, agents, runMessages } from '../../lib/db/schema'
import { remoteKey } from '@mikka/protocol/repository'

/** Provide a real eligible repository and local worker for an existing synthetic thread. */
export async function threadBranchPlacement(pool: Pool, owner: string, runs: string[]) {
  const deviceId = randomUUID(), repoId = randomUUID()
  const remote = 'https://github.com/acme/branch-' + repoId + '.git'
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,harnesses,"lastSeenAt","sessionOpenedAt")
    VALUES ($1,$2,'Branch fixture','local',true,'[{"harness":"codex","installed":true,"toolApproval":true}]',now(),now())`, [deviceId, owner])
  await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl") VALUES ($1,$2,$3,$4,$5)`,
    [repoId, deviceId, owner, remoteKey(remote), remote])
  const db = drizzle(pool)
  await db.execute(sql`UPDATE ${agents} SET "deviceId"=${deviceId} WHERE "userId"=${owner}
    AND id IN (SELECT "agentId" FROM ${agentRuns} WHERE "userId"=${owner} AND id=ANY(${sql.param(runs)}::uuid[]))`)
  await db.execute(sql`UPDATE ${agentRuns} SET "deviceId"=${deviceId},"deviceRepoId"=${repoId},
    "agentDefinition"='{"harness":"codex","model":"gpt-5.4"}'::jsonb || COALESCE("agentDefinition",'{}'::jsonb)
    WHERE "userId"=${owner} AND id=ANY(${sql.param(runs)}::uuid[])`)
  return { deviceId, repoId }
}

/** A branch request refers to an existing owner message in the selected task. */
export async function threadBranchMessage(pool: Pool, owner: string, runId: string) {
  const id = randomUUID()
  await drizzle(pool).insert(runMessages).values({
    id, runId, userId: owner, text: 'Trace this caller in the repository', origin: 'owner', deliveredAt: new Date(),
  })
  return id
}

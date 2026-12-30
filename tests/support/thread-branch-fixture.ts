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
  await bindBranchAccounts(pool, owner, runs)
  return { deviceId, repoId }
}

/** Use the same device, payer and workspace snapshot required of a real
 * Worker. An arbitrary model string is not authority to reuse a login. */
export async function bindBranchAccounts(pool: Pool, owner: string, runs: string[]) {
  const { freezeWorkerDefinition } = await import('../../lib/agent-kit/worker')
  const { freezeExecutionIdentity } = await import('../../lib/execution-identity')
  const { rows } = await drizzle(pool).execute<{
    id: string; userId: string; botId: string | null; workspaceId: string; deviceId: string
    agentDefinition: { harness: 'codex' | 'claude_code'; model: string }
  }>(sql`SELECT id, "userId", "botId", "workspaceId", "deviceId", "agentDefinition"
    FROM ${agentRuns} WHERE "userId"=${owner} AND id=ANY(${sql.param(runs)}::uuid[])`)
  const keyId = randomUUID()
  const claude = rows[0].agentDefinition.harness === 'claude_code'
  await pool.query(`INSERT INTO model_api_keys (id,"ownerId",provider,protocol,ciphertext,iv,"keyVersion",last4,models,"responsesApi")
    VALUES ($1,$2,$3,$3,'synthetic','synthetic',1,'test',$4,$5)`,
    [keyId,owner,claude ? 'anthropic' : 'openai',JSON.stringify(rows.map(r => r.agentDefinition.model)),!claude])
  for (const row of rows) {
    const { harness, model } = row.agentDefinition
    const agentDefinition = { ...row.agentDefinition, ...freezeWorkerDefinition({
      harness, model, instructions: 'Local branch fixture', prompt: 'Review project', parent: null, executionId: null,
      apiKey: { keyId, model },
    }) }
    const executionIdentity = await freezeExecutionIdentity(pool, { ...row, agentDefinition }, pool, row.workspaceId)
    await drizzle(pool).execute(sql`UPDATE ${agentRuns} SET "agentDefinition"=${JSON.stringify({ ...agentDefinition,executionIdentity })}::jsonb
      WHERE id=${row.id} AND "userId"=${owner}`)
  }
}

/** A branch request refers to an existing owner message in the selected task. */
export async function threadBranchMessage(pool: Pool, owner: string, runId: string) {
  const id = randomUUID()
  await drizzle(pool).insert(runMessages).values({
    id, runId, userId: owner, text: 'Trace this caller in the repository', origin: 'owner', deliveredAt: new Date(),
  })
  return id
}

import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns } from '../../lib/db/schema'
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
  return keyId
}

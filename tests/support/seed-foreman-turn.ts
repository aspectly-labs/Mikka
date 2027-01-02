import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'

export interface SeedForemanTurnInput {
  threadId: string
  ownerId: string
  workspaceId: string
  botId: string
  environmentId: string
  message: string
  response?: string | null
  outcome?: 'answer' | 'question' | 'execution' | 'cancelled' | 'failed' | null
  settings?: Record<string, unknown>
  repositoryKey?: string
  workerRunId?: string | null
  createdAt: Date
  finishedAt?: Date | null
}

export async function seedForemanTurn(pool: Pool, input: SeedForemanTurnInput): Promise<string> {
  const attemptId = randomUUID()
  const outcome = input.outcome ?? null
  const finishedAt = outcome ? (input.finishedAt ?? input.createdAt) : null
  const settings = input.settings ?? (input.repositoryKey ? { repositoryKey: input.repositoryKey } : {})
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existing = await client.query<{ id: string; nextPos: number }>(
      `SELECT ft.id, coalesce(max(fa.position), 0) + 1 AS "nextPos"
       FROM factory_tasks ft LEFT JOIN factory_attempts fa ON fa."taskId"=ft.id
       WHERE ft."threadId"=$1 GROUP BY ft.id LIMIT 1`,
      [input.threadId],
    )
    const taskId = existing.rows[0]?.id ?? randomUUID()
    const pos = existing.rows[0]?.nextPos ?? 1
    if (!existing.rows[0]) {
      await client.query(
        `INSERT INTO factory_tasks (id,"userId","workspaceId","threadId","botId",route,stage,status,"attemptId",reason)
         VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,'clarify','passed',$6,'foreman')`,
        [taskId, input.ownerId, input.workspaceId, input.threadId, input.botId, attemptId],
      )
    } else {
      await client.query(`UPDATE factory_tasks SET "attemptId"=$2 WHERE id=$1`, [taskId, attemptId])
    }
    await client.query(
      `INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,reason,"createdAt","finishedAt")
       VALUES ($1,$2,'clarify',$3,$3,'passed','foreman',$4,$5)`,
      [attemptId, taskId, pos, input.createdAt, finishedAt],
    )
    await client.query(
      `INSERT INTO factory_thread_turns
        (attempt_id,thread_id,owner_id,workspace_id,bot_id,environment_id,request_id,request_hash,
         message,settings,runtime,outcome,response,worker_run_id,created_at,finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16)`,
      [
        attemptId, input.threadId, input.ownerId, input.workspaceId, input.botId, input.environmentId,
        randomUUID(), 'hash-' + attemptId, input.message,
        JSON.stringify(settings),
        JSON.stringify({ harness: 'ai_sdk', model: 'gpt-5.4' }),
        outcome, input.response ?? null, input.workerRunId ?? null, input.createdAt, finishedAt,
      ],
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
  return attemptId
}

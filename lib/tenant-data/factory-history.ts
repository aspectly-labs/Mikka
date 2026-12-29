import { sql } from 'drizzle-orm'
import { agentRuns, agents, devices, factoryAttempts, factoryTasks } from '../db/schema'
import { FACTORY_STAGES } from '../factory/contract'
import { pgStatement } from './pg-statement'

export function attemptHistory(task: { id: string; userId: string; issueId: string }) {
  return pgStatement(sql`SELECT a.id,a.stage,a.position,a.status,a."candidateId",a."createdAt",a."finishedAt",a.reason,
      a."runId" AS "boundRunId",r.id AS "runId",left(r.report->>'summary',4000) AS summary,left(a.output->'completion'->>'summary',4000) AS "completionSummary",
      a.output->>'requestEpoch' AS "requestEpoch",a.output->>'reasonCode' AS "reasonCode",
      r.status AS "runStatus",r."createdAt" AS "runCreatedAt",r."startedAt",r."finishedAt" AS "runFinishedAt",r."agentId",
      left(COALESCE(r."agentDefinition"->'agentProfile'->>'name',r."agentDefinition"->>'name',agent.name),200) AS "agentName",
      left(COALESCE(r."agentDefinition"->>'harness',agent.harness),200) AS harness,left(r."agentDefinition"->>'model',200) AS model,
      device.id AS "deviceId",left(device.name,200) AS "deviceName",device.kind AS "deviceKind"
    FROM ${factoryAttempts} a
    LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=${task.userId} AND r."issueId"=${task.issueId}
    LEFT JOIN ${agents} agent ON agent.id=r."agentId" AND agent."userId"=${task.userId}
    LEFT JOIN ${devices} device ON device.id=r."deviceId" AND device."ownerId"=${task.userId}
    JOIN ${factoryTasks} t ON t.id=a."taskId" AND t."userId"=${task.userId} AND t."issueId"=${task.issueId}
    WHERE a."taskId"=${task.id} AND a.stage=ANY(${sql.param(FACTORY_STAGES)}::text[]) ORDER BY a.position,a.id`)
}

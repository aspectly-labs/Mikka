import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { routeStage, type FactoryRoute, type FactoryStatus, type FactoryStage } from './contract'

type Route = Omit<FactoryRoute, 'issueId'>
type Owner = { issueId: string; scopeVersion: number | null } | { threadId: string }
type Scope = Owner & { userId: string; workspaceId: string; botId: string | null }

/** Start work in the same Factory ledger, regardless of its product owner. */
export async function insertFactoryRoute<R extends Route>(tx: Pick<PoolClient, "query">, scope: Scope, route: R) {
  const issueId = 'issueId' in scope ? scope.issueId : null
  const threadId = 'threadId' in scope ? scope.threadId : null
  const scopeVersion = 'scopeVersion' in scope ? scope.scopeVersion : null
  const stage = routeStage(route)
  const status: FactoryStatus = stage === 'clarify' ? 'waiting' : 'pending'
  const task = { id: randomUUID(), ...scope, issueId, scopeVersion, sourceEventId: route.sourceEventId,
    route: { ...route, flowVersion: 2 as const }, stage, status, revision: 1, attemptId: randomUUID(), candidateId: null,
    reason: route.rationale }
  await tx.query(`INSERT INTO factory_tasks (id,"userId","issueId",thread_id,"sourceEventId",route,stage,status,revision,"attemptId",reason,"botId","scopeVersion","workspaceId")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$10,$11,$12,$13)`,
    [task.id, scope.userId, issueId, threadId, task.sourceEventId, JSON.stringify(task.route), stage, status,
      task.attemptId, task.reason, scope.botId, scopeVersion, scope.workspaceId])
  await tx.query('INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,reason,output) VALUES ($1,$2,$3,1,1,$4,$5,$6)',
    [task.attemptId, task.id, stage, status, task.reason, JSON.stringify({ requestEpoch: task.sourceEventId })])
  return task
}

/** Append the next stage without changing the prior attempt or its receipts. */
export async function addFactoryAttempt(tx: PoolClient, task: { id: string; candidateId: string | null; sourceEventId: string }, stage: FactoryStage, reason: string) {
  const id = randomUUID()
  await tx.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"candidateId",reason,output)
    SELECT $1,$2,$3,coalesce(max(ordinal) FILTER (WHERE stage=$3),0)+1,coalesce(max(position),0)+1,'pending',$4,$5,$6 FROM factory_attempts WHERE "taskId"=$2`,
    [id, task.id, stage, task.candidateId, reason, JSON.stringify({ requestEpoch: task.sourceEventId })])
  return id
}

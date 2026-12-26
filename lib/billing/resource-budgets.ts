import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, threads } from '@/lib/db/schema'
import type { Pool, PoolClient } from 'pg'
import type { hostedBillingScope } from '@/lib/abuse/context'
import { MICRO_USD_PER_POINT } from './points'

export type { BudgetScope, BudgetPeriod, ResourceBudgetView } from './contract'
import type { BudgetScope, ResourceBudgetView } from './contract'
import type { BillingManagementView } from './management-contract'
export type BillingAttribution = NonNullable<ReturnType<typeof hostedBillingScope.getStore>>

export async function readBillingResourceTargets(query: Pick<Pool, 'query'>, workspaceId: string) {
  const { rows } = await query.query<BillingManagementView['resourceTargets'][number]>(`
    select id,kind,visibility,"ownerId" from resource_access_policies
    where "workspaceId"=$1 and kind in ('project','thread') order by kind,id limit 200`, [workspaceId])
  return rows
}

/** Same receipt ledger, including unknown-cost holds; no estimates are reported as settled charges. */
export async function readResourceBudgets(query: Pick<Pool | PoolClient, 'query'>, workspaceIds: string[]): Promise<ResourceBudgetView[]> {
  const rows = await budgetRows(query, workspaceIds)
  return rows.map(({ budget }) => budget)
}

// The ACL names the root execution. Metering uses its persisted work thread.
async function budgetRows(query: Pick<Pool | PoolClient, 'query'>, workspaceIds: string[]) {
  const { sql: text, params } = new PgDialect().sqlToQuery(sql`SELECT b.id,b."workspaceId",b.scope,b."scopeId",b.period,b."limitPoints",b."warningPercent",
    ${threads.id} AS "threadId",
    COALESCE(usage.spent,0)::float8 AS spent,COALESCE(usage.held,0)::float8 AS held
    FROM billing_resource_budgets b
    LEFT JOIN ${agentRuns} ON ${agentRuns.id}=CASE WHEN b.scope='thread' THEN b."scopeId"::uuid END
      AND ${agentRuns.workspaceId}=b."workspaceId"
    LEFT JOIN ${threads} ON ${threads.id}=${agentRuns.threadId} AND ${threads.workspaceId}=b."workspaceId"
      AND ${threads.ownerId}=${agentRuns.userId} AND ${threads.issueId} IS NOT DISTINCT FROM ${agentRuns.issueId}
    LEFT JOIN LATERAL (SELECT
      sum(CASE WHEN u.state='settled' THEN COALESCE(u."costMicroUsd",0) ELSE 0 END) AS spent,
      sum(CASE WHEN u.state IN ('pending','unknown') THEN COALESCE(u."costMicroUsd",u."holdMicroUsd") ELSE 0 END) AS held
      FROM hosted_usage u WHERE ((b.scope='workspace' AND u."workspaceId"=b."workspaceId") OR COALESCE(u."usageWorkspaceId",u."workspaceId")=b."workspaceId")
      AND (b.scope='workspace' OR (b.scope='member' AND u."actorId"=b."scopeId") OR (b.scope='project' AND u."usageProjectId"::text=b."scopeId")
        OR (b.scope='thread' AND (u."usageThreadId"::text=b."scopeId" OR u."usageThreadId"=${threads.id}))
        OR (b.scope='run' AND u."usageRunId"::text=b."scopeId"))
      AND u.state<>'failed' AND COALESCE(u."billingSource",'credits')='credits'
      AND u."createdAt">=CASE b.period WHEN 'month' THEN date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        WHEN 'day' THEN date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' ELSE 'epoch'::timestamptz END) usage ON true
    WHERE b."workspaceId"=ANY(${sql.param(workspaceIds)}::uuid[]) ORDER BY b.scope,b."scopeId",b.period`)
  const { rows } = await query.query<Omit<ResourceBudgetView, 'spentPoints' | 'reservedPoints' | 'committedPoints' | 'remainingPoints' | 'thresholdReached' | 'exhausted'> & { spent: number; held: number; threadId: string | null }>(text, params)
  return rows.map(({ spent, held, threadId, ...row }) => {
    const spentPoints = spent / MICRO_USD_PER_POINT, reservedPoints = held / MICRO_USD_PER_POINT, committedPoints = spentPoints + reservedPoints
    const budget = { ...row, spentPoints, reservedPoints, committedPoints, remainingPoints: Math.max(0, row.limitPoints - committedPoints),
      thresholdReached: committedPoints >= row.limitPoints * row.warningPercent / 100, exhausted: committedPoints >= row.limitPoints }
    return { budget, threadId }
  })
}

export async function resourceBudgetAdmission(query: Pick<Pool | PoolClient, 'query'>, accountWorkspaceId: string, attribution: BillingAttribution, estimate: number, requireCompleteAttribution = true): Promise<boolean> {
  const budgets = await budgetRows(query, [...new Set([accountWorkspaceId, attribution.workspaceId])])
  const scopeIds: Record<BudgetScope, string | null | undefined> = { workspace: attribution.workspaceId, member: attribution.actorId ?? attribution.ownerId,
    project: attribution.projectId, thread: attribution.threadId, run: attribution.runId }
  for (const { budget, threadId } of budgets) {
    if (budget.scope !== 'workspace') {
      if (budget.workspaceId !== attribution.workspaceId) continue
      // Dropping actor/resource IDs must never bypass a configured narrower cap.
      if (requireCompleteAttribution && !attribution.attributionComplete) return false
      const boundThread = budget.scope === 'thread' && threadId && threadId === attribution.threadId
      if (!boundThread && budget.scopeId !== scopeIds[budget.scope]) continue
    }
    if (budget.exhausted || budget.remainingPoints * MICRO_USD_PER_POINT < estimate) return false
  }
  return true
}

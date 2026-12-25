import 'server-only'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { ApiSession } from '@/lib/api-auth'
import { db, pool } from '@/lib/db'
import { agentRuns, issues } from '@/lib/db/schema'
import { issueVisibility } from '@/lib/issue-visibility'
import { resourceAccessPredicate } from '@/lib/resource-access/predicate'
import { isThreadRootSql } from '@/lib/threads/history-sql'
import { taskThreadRunPredicate } from '@/lib/task-thread-run'
import { withBudgetLabelScope } from './budget-label-scope'
import type { BillingScope } from './management-contract'

const thread = alias(agentRuns, 'r')

/** Only names of owned, readable Thread roots that already have a budget. */
export async function readBudgetThreadLabels(reader: ApiSession['user'], scope: BillingScope, workspaceId: string) {
  return withBudgetLabelScope(reader, scope, workspaceId, async () => {
    const { rows: [metadata] } = await pool.query<{ available: boolean }>(
      "select to_regclass('resource_access_policies') is not null available",
    )
    if (!metadata?.available) return []
    const visibility = await issueVisibility(reader, false, workspaceId, db, { withTeamLinks: false })
    if (!visibility.workspaceIds.includes(workspaceId)) return []
    const rows = await db.select({ id: thread.id, name: thread.title }).from(thread)
      .leftJoin(issues, eq(issues.id, thread.issueId))
      .where(and(
        eq(thread.workspaceId, workspaceId), eq(thread.userId, reader.id), isNull(thread.deletedAt),
        inArray(thread.kind, ['implement', 'plan']), sql.raw(taskThreadRunPredicate('r')),
        sql`${thread.threadRelation} is distinct from 'subagent'`,
        // A fork or side thread has a parent but starts its own conversation.
        or(isNull(thread.parentRunId), inArray(thread.threadRelation, ['fork', 'side'])),
        sql.raw(isThreadRootSql('r')),
        or(isNull(thread.issueId), and(eq(issues.workspaceId, workspaceId), visibility.predicate)),
        resourceAccessPredicate(reader.id, thread.workspaceId, 'thread', thread.id),
        sql`exists (select 1 from billing_resource_budgets b where b."workspaceId" = ${thread.workspaceId}
          and b.scope = 'thread' and b."scopeId" = ${thread.id}::text)`,
        sql`btrim(${thread.title}) <> ''`,
      )).orderBy(thread.id)
    return rows.filter((row): row is { id: string; name: string } => row.name !== null)
  })
}

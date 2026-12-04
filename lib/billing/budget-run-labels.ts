import 'server-only'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { ApiSession } from '@/lib/api-auth'
import { db, pool } from '@/lib/db'
import { agentRuns, issues } from '@/lib/db/schema'
import { issueVisibility } from '@/lib/issue-visibility'
import { resourceAccessPredicate } from '@/lib/resource-access/predicate'
import { taskThreadRunPredicate } from '@/lib/task-thread-run'
import { withBudgetLabelScope } from './budget-label-scope'
import type { BillingScope } from './management-contract'

const run = alias(agentRuns, 'r')

/** A Run budget names its exact execution. A stored title alone may be shared by every retry. */
export async function readBudgetRunLabels(reader: ApiSession['user'], scope: BillingScope, workspaceId: string) {
  return withBudgetLabelScope(reader, scope, workspaceId, async () => {
    const { rows: [metadata] } = await pool.query<{ available: boolean }>(
      "select to_regclass('resource_access_policies') is not null available",
    )
    if (!metadata?.available) return []
    const visibility = await issueVisibility(reader, false, workspaceId, db, { withTeamLinks: false })
    if (!visibility.workspaceIds.includes(workspaceId)) return []
    const rows = await db.select({ id: run.id, name: run.title, createdAt: run.createdAt }).from(run)
      .leftJoin(issues, eq(issues.id, run.issueId))
      .where(and(
        eq(run.workspaceId, workspaceId), eq(run.userId, reader.id), isNull(run.deletedAt),
        inArray(run.kind, ['implement', 'plan']), sql.raw(taskThreadRunPredicate('r')),
        sql`${run.threadRelation} is distinct from 'subagent'`,
        or(isNull(run.parentRunId), inArray(run.threadRelation, ['fork', 'side'])),
        or(isNull(run.issueId), and(eq(issues.workspaceId, workspaceId), visibility.predicate)),
        resourceAccessPredicate(reader.id, run.workspaceId, 'thread', run.id),
        sql`exists (select 1 from billing_resource_budgets b where b."workspaceId" = ${run.workspaceId}
          and b.scope = 'run' and b."scopeId" = ${run.id}::text)`,
        sql`btrim(${run.title}) <> ''`,
      )).orderBy(run.id)

    const unique = new Map<string, { id: string; name: string; createdAt: string } | null>()
    for (const { id, name, createdAt } of rows) {
      const time = createdAt.getTime()
      if (!name?.trim() || !Number.isFinite(time)) continue
      // Match display precision. A same-title, same-second collision supplies no label for either row.
      const second = new Date(Math.floor(time / 1_000) * 1_000).toISOString().replace('.000Z', 'Z')
      const key = JSON.stringify([name.normalize().trim().replace(/\s+/g, ' ').toLowerCase(), second])
      unique.set(key, unique.has(key) ? null : { id, name, createdAt: second })
    }
    return [...unique.values()].filter(label => label !== null)
  })
}

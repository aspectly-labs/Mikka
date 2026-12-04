import 'server-only'
import { pool } from '@/lib/db'
import type { ApiSession } from '@/lib/api-auth'
import { accessibleProjectNames } from '@/lib/project-access'
import { withBudgetLabelScope } from './budget-label-scope'
import type { BillingScope } from './management-contract'
import { readBillingResourceTargets } from './resource-budgets'

/** Project names are content. Billing authority alone never grants their read. */
export async function readBudgetProjectLabels(reader: ApiSession['user'], scope: BillingScope, workspaceId: string) {
  return withBudgetLabelScope(reader, scope, workspaceId, async tx => {
    const { rows: [metadata] } = await pool.query<{ available: boolean }>(
      "select to_regclass('resource_access_policies') is not null available",
    )
    if (!metadata?.available) return []
    const [targets, saved] = await Promise.all([
      readBillingResourceTargets(pool, workspaceId),
      pool.query<{ id: string }>(`select distinct "scopeId" as id from billing_resource_budgets
        where "workspaceId"=$1 and scope='project'`, [workspaceId]),
    ])
    const eligible = new Set([...targets.filter(target => target.kind === 'project').map(target => target.id), ...saved.rows.map(row => row.id)])
    return eligible.size ? accessibleProjectNames(reader, workspaceId, tx, eligible) : []
  })
}

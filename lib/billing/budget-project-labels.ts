import 'server-only'
import { pool } from '@/lib/db'
import { ActionFailureError } from '@/lib/action-error'
import type { ApiSession } from '@/lib/api-auth'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { getOrganizationWorkspaceIds, requireOrganizationAdmin } from '@/lib/governance/organizations'
import { accessibleProjectNames } from '@/lib/project-access'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { requireWorkspace, WorkspaceError, type WorkspaceTransaction } from '@/lib/workspace-access'
import { workspaceDb } from '@/lib/workspace-db'
import type { BillingScope } from './management-contract'
import { readBillingResourceTargets } from './resource-budgets'

async function requireBudgetScope(tx: WorkspaceTransaction, reader: ApiSession['user'], scope: BillingScope, workspaceId: string) {
  if (scope.kind === 'workspace') {
    if (scope.id !== workspaceId) throw new WorkspaceError('workspaceAccessDenied')
    await requireWorkspace(tx, workspaceId, reader.id, true, reader[enterprisePrincipal], 'share')
    return
  }
  await requireOrganizationAdmin(tx, scope.id, reader.id)
  if (!(await getOrganizationWorkspaceIds(tx, scope.id)).includes(workspaceId)) throw new WorkspaceError('workspaceAccessDenied')
}

/** Project names are content. Billing authority alone never grants their read. */
export async function readBudgetProjectLabels(reader: ApiSession['user'], scope: BillingScope, workspaceId: string) {
  try {
    return await withTaskWorkspace(reader, workspaceId, async (_workspace, tx) => {
      await requireBudgetScope(tx, reader, scope, workspaceId)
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
  } catch (error) {
    if (!(error instanceof ActionFailureError) || error.code !== 'workspaceAccessDenied') throw error
    // A finance-only administrator still has access to the financial response.
    await workspaceDb.transaction(tx => requireBudgetScope(tx, reader, scope, workspaceId))
    return []
  }
}

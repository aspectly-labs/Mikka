import 'server-only'
import { ActionFailureError } from '@/lib/action-error'
import type { ApiSession } from '@/lib/api-auth'
import { pool } from '@/lib/db'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { getOrganizationWorkspaceIds, requireOrganizationAdmin } from '@/lib/governance/organizations'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { requireWorkspace, WorkspaceError, type WorkspaceTransaction } from '@/lib/workspace-access'
import { workspaceDb } from '@/lib/workspace-db'
import type { BillingScope } from './management-contract'

async function requireBudgetScope(tx: WorkspaceTransaction, reader: ApiSession['user'], scope: BillingScope, workspaceId: string) {
  if (scope.kind === 'workspace') {
    if (scope.id !== workspaceId) throw new WorkspaceError('workspaceAccessDenied')
    await requireWorkspace(tx, workspaceId, reader.id, true, reader[enterprisePrincipal], 'share')
    return
  }
  await requireOrganizationAdmin(tx, scope.id, reader.id)
  if (!(await getOrganizationWorkspaceIds(tx, scope.id)).includes(workspaceId)) throw new WorkspaceError('workspaceAccessDenied')
}

/** Content-bearing Billing views require both finance authority and current Workspace admission. */
export async function withBudgetLabelScope<T>(reader: ApiSession['user'], scope: BillingScope, workspaceId: string, read: (tx: WorkspaceTransaction) => Promise<T[]>) {
  try {
    return await withTaskWorkspace(reader, workspaceId, async (_workspace, tx) => {
      await requireBudgetScope(tx, reader, scope, workspaceId)
      const { rows: [metadata] } = await pool.query<{ available: boolean }>(
        "select to_regclass('resource_access_policies') is not null available",
      )
      if (!metadata?.available) return []
      return read(tx)
    })
  } catch (error) {
    if (!(error instanceof ActionFailureError) || error.code !== 'workspaceAccessDenied') throw error
    await workspaceDb.transaction(tx => requireBudgetScope(tx, reader, scope, workspaceId))
    return []
  }
}

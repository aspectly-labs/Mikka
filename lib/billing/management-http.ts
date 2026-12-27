import 'server-only'
import { z } from 'zod'
import { apiWorkspaceAllowed, type ApiSession } from '@/lib/api-auth'
import { desktopSameOriginRequest } from '@/lib/desktop-auth'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { requireEnterpriseOrganization } from '@/lib/enterprise/access'
import { GovernanceError } from '@/lib/governance/errors'
import { governanceJson } from '@/lib/governance/http'
import { WorkspaceError } from '@/lib/workspace-access'
import { isActionErrorCode } from '@/lib/workspace-admin/action'
import { billingManagementView, mutateBillingManagement } from './management'
import type { BillingScope } from './management-contract'

export async function billingManagementResponse(request: Request, scope: BillingScope, session: ApiSession, workspaceJson?: string) {
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } })
  try {
    if (scope.kind === 'workspace' ? !apiWorkspaceAllowed(session, scope.id) : Boolean(session.tokenWorkspaceId)) throw new WorkspaceError('workspaceAccessDenied')
    if (scope.kind === 'organization') await requireEnterpriseOrganization(session.user.id, z.uuid().parse(scope.id), session.session.id)
    if (request.method === 'GET') {
      const query = new URL(request.url).searchParams
      if (query.get('view') === 'project-budget-labels') {
        const workspaceId = z.uuid().parse(query.get('budgetWorkspace'))
        const { readBudgetProjectLabels } = await import('./budget-project-labels')
        return json({ projects: await readBudgetProjectLabels(session.user, scope, workspaceId) })
      }
      if (query.get('view') === 'thread-budget-labels') {
        const workspaceId = z.uuid().parse(query.get('budgetWorkspace'))
        const { readBudgetThreadLabels } = await import('./budget-thread-labels')
        return json({ threads: await readBudgetThreadLabels(session.user, scope, workspaceId) })
      }
      if (query.get('view') === 'run-budget-labels') {
        const workspaceId = z.uuid().parse(query.get('budgetWorkspace'))
        const { readBudgetRunLabels } = await import('./budget-run-labels')
        return json({ runs: await readBudgetRunLabels(session.user, scope, workspaceId) })
      }
      return json(await billingManagementView(
        session.user.id,
        scope,
        query.get('budgetWorkspace'),
        session.user[enterprisePrincipal],
        query.get('usageMember'),
        query.get('month'),
      ))
    }
    if (!desktopSameOriginRequest(request) || !request.headers.get('content-type')?.startsWith('application/json')) throw new WorkspaceError('workspaceAccessDenied')
    // Workspace schema output is also bounded: JSON expands exponent notation and normalizes non-finite numbers.
    if (workspaceJson !== undefined && Buffer.byteLength(workspaceJson) > 16_384) throw new GovernanceError('invalid_request')
    const body = workspaceJson === undefined ? await governanceJson(request) : JSON.parse(workspaceJson)
    return json(await mutateBillingManagement(session.user.id, scope, body, session.user[enterprisePrincipal]))
  } catch (error) {
    if (error instanceof z.ZodError) return json({ error: 'validationGeneric' }, 400)
    if (error instanceof GovernanceError) return json({ error: error.detail === 'access_denied' ? 'workspaceAccessDenied' : error.detail === 'invalid_request' ? 'validationGeneric' : 'billingPolicyChanged' }, error.detail === 'access_denied' ? 403 : error.detail === 'invalid_request' ? 400 : 409)
    if (error instanceof WorkspaceError) return json({ error: isActionErrorCode(error.code) ? error.code : 'generic' }, error.code === 'workspaceAccessDenied' ? 403 : 409)
    console.error('billing_management_failed', { name: error instanceof Error ? error.name : 'UnknownError' })
    return json({ error: 'generic' }, 500)
  }
}

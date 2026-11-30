import 'server-only'
import { activeTaskWorkspaces } from '@/lib/task-workspace'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'

/** Trusted entry classes that may establish a tenant scope. Request bodies can never do so. */
export type TenantScopeSource = 'http-route' | 'background-job' | 'account-export'

/**
 * The narrow tenant authority a data-access reader may use. It deliberately
 * carries provenance, not a policy snapshot: membership, workspace kind and
 * Enterprise policy are re-evaluated by activeTaskWorkspaces on every refresh.
 */
export interface TenantScope {
  readonly userId: string
  readonly workspaceId?: string
  readonly principal?: EnterprisePrincipal
  readonly source: TenantScopeSource
  readonly policy: 'live-workspace-enterprise'
}

export function createTenantScope(reader: {
  id: string; [tokenWorkspace]?: string; [enterprisePrincipal]?: EnterprisePrincipal
}, source: TenantScopeSource): TenantScope {
  if (!reader?.id) throw new Error('A tenant scope requires a trusted authenticated user')
  return Object.freeze({
    userId: reader.id,
    ...(reader[tokenWorkspace] ? { workspaceId: reader[tokenWorkspace] } : {}),
    ...(reader[enterprisePrincipal] ? { principal: reader[enterprisePrincipal] } : {}),
    source,
    policy: 'live-workspace-enterprise',
  })
}

function scopeReader(scope: TenantScope) {
  return {
    id: scope.userId,
    ...(scope.workspaceId ? { [tokenWorkspace]: scope.workspaceId } : {}),
    ...(scope.principal ? { [enterprisePrincipal]: scope.principal } : {}),
  }
}

/** Live tenant ids for this exact scope; membership and Enterprise state are never cached here. */
export async function tenantScopeWorkspaceIds(scope: TenantScope, requestedId?: string): Promise<string[]> {
  return (await activeTaskWorkspaces(scopeReader(scope), requestedId)).map(workspace => workspace.id)
}

/** Live point check used before opening or continuing protected tenant bytes. */
export async function tenantScopeAllows(scope: TenantScope, workspaceId: string): Promise<boolean> {
  return (await tenantScopeWorkspaceIds(scope, workspaceId)).includes(workspaceId)
}

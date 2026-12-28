import type { Pool, PoolClient } from 'pg'
import type { SharingRule } from '@/lib/db/governance-schema'
import { GovernanceError } from './errors'

type Query = Pick<Pool | PoolClient, 'query'>
export type OrganizationResourcePolicy = {
  organizationId: string | null; mcpSharing: SharingRule; allowedModelProviders: string[] | null
}

/** Re-read at the existing authority boundary; no cache can turn an organization deny into a grant. */
export async function workspaceResourcePolicy(workspaceId: string, membership?: Query): Promise<OrganizationResourcePolicy> {
  const query = membership ?? (await import('@/lib/workspace-db')).workspacePool
  const { rows: [row] } = await query.query<{ kind: string } & OrganizationResourcePolicy>(`select w.kind,l."organizationId",p."mcpSharing",p."allowedModelProviders"
    from mikka_workspaces w left join mikka_organization_workspaces l on l."workspaceId"=w.id
    left join mikka_organization_resource_policies p on p."organizationId"=l."organizationId" where w.id=$1`, [workspaceId])
  if (!row) throw new GovernanceError('access_denied')
  if (row.kind === 'personal' || !row.organizationId) return { organizationId: null, mcpSharing: 'allow', allowedModelProviders: null }
  return { organizationId: row.organizationId, mcpSharing: row.mcpSharing ?? 'allow', allowedModelProviders: row.allowedModelProviders ?? null }
}

/** The Organization's mcpSharing rule governs sharing personal Skills. */
export async function organizationSkillAllowed(workspaceId: string, skillId: string, ownerId: string, membership: Query) {
  const policy = await workspaceResourcePolicy(workspaceId, membership)
  if (!policy.organizationId) return true
  if (policy.mcpSharing === 'deny') return false
  const { rows: [approval] } = await membership.query<{ status: string }>(`select status from mikka_organization_resource_approvals
    where "organizationId"=$1 and "workspaceId"=$2 and kind='skill' and "resourceId"=$3 and "ownerId"=$4`, [policy.organizationId, workspaceId, skillId, ownerId])
  if (approval?.status === 'denied') return false
  return policy.mcpSharing === 'allow' || approval?.status === 'approved'
}

export async function assertOrganizationModelProvider(workspaceId: string, provider: string, membership?: Query) {
  const policy = await workspaceResourcePolicy(workspaceId, membership)
  if (policy.allowedModelProviders !== null && !policy.allowedModelProviders.includes(provider)) throw new GovernanceError('access_denied')
  return policy.allowedModelProviders !== null
}

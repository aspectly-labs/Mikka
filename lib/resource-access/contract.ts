/** Resource permissions never replace active Workspace/Enterprise authority.
 * A content grant is not a credential, device or billing authorization. */
export const RESOURCE_KINDS = ['project', 'task', 'thread', 'bot', 'chat', 'artifact'] as const
export type ResourceKind = typeof RESOURCE_KINDS[number]
export type ResourceAction = 'canDiscover' | 'canReadMetadata' | 'canReadContent' | 'canComment' | 'canSteer' | 'canApprove'
  | 'canManageAccess' | 'canTransfer' | 'canUseCredential' | 'canUseMachine' | 'canViewUsage' | 'canViewBilling'
type ResourceVisibility = 'shared' | 'private' | 'quarantined'
export type ResourceReference = { kind: ResourceKind; id: string; workspaceId: string }
export type ResourcePolicy = ResourceReference & { ownerId: string | null; visibility: ResourceVisibility; revision: number;
  parentKind: ResourceKind | null; parentId: string | null; provenance: string; createdAt: Date; updatedAt: Date }

/** Only these can be granted through content-sharing APIs. The other resource
 * authorities have their own admission and must never be created by sharing. */
export const SHARING_GRANT_ACTIONS: readonly ResourceAction[] = ['canReadContent', 'canComment', 'canSteer', 'canApprove', 'canViewUsage']

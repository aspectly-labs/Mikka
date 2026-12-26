import 'server-only'
import { issueVisibilityPredicate } from '@/lib/issue-visibility-policy'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { activeTaskWorkspaces } from '@/lib/task-workspace'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'

/** A session principal or an API principal pinned to an authenticated workspace. */
export type IssueReader = string | { id: string; [tokenWorkspace]?: string; [enterprisePrincipal]?: EnterprisePrincipal }

/** Team links group tasks. Only current tenant admission and the task ACL grant visibility. */
export async function issueVisibility(reader: IssueReader, includeDeleted = false, workspaceId?: string) {
  const userId = typeof reader === 'string' ? reader : reader.id
  const workspaceIds = (await activeTaskWorkspaces(reader, workspaceId)).map(workspace => workspace.id)
  return { predicate: issueVisibilityPredicate(userId, workspaceIds, includeDeleted), workspaceIds }
}

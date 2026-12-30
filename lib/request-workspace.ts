import 'server-only'
import { cookies } from '@/lib/server-runtime/headers'
import { activeTaskWorkspaces } from '@/lib/task-workspace'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import { currentRequestScope } from '@/apps/api/src/context'
import { workspaceSelection } from '@/lib/workspace-selection'

export type RequestWorkspaceUser = { id: string; [tokenWorkspace]?: string; [enterprisePrincipal]?: EnterprisePrincipal }

/** Resolve a verified API request's tenant without creating or changing one.
 * PATs retain their pinned tenant. A browser's selection only narrows freshly
 * checked membership; the cookie never supplies authentication or membership. */
export async function effectiveRequestWorkspace(user: RequestWorkspaceUser): Promise<string | null> {
  const selection = workspaceSelection(currentRequestScope()?.headers)
  if (selection.present && !selection.workspaceId) return null
  const pinned = user[tokenWorkspace]
  if (pinned && selection.present && selection.workspaceId !== pinned) return null
  if (!pinned && user[enterprisePrincipal]?.kind !== 'session') return null
  const requestedId = selection.workspaceId ?? pinned
  const choices = await activeTaskWorkspaces(user, requestedId)
  if (!choices.length) return null
  if (requestedId) return choices[0].id
  const selected = (await cookies()).get('mikka-workspace')?.value
  // Match the ordinary workspace context for a fresh, cookie-less session,
  // including people who joined a team before creating their personal space.
  return choices.find(workspace => workspace.id === selected)?.id
    ?? choices.find(workspace => workspace.kind === 'personal')?.id ?? choices[0].id
}

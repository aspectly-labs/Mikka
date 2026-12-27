'use server'

import { getLocale } from '@/lib/intl/i18n-server'
import { renameGeneratedWorkspace } from '@/lib/workspace-name'
import { withFreshSession } from '@/lib/fresh-session'
import { cookies, headers } from '@/lib/server-runtime/headers'
import type { ActionResult } from '@/lib/action-result'
import { auditRequestContext } from '@/lib/audit/record'
import { workspaceAction } from '@/lib/workspace-admin/action'
import { currentWorkspaceActor } from '@/lib/workspace-admin/current'
import { deleteWorkspaceData, readWorkspaceGeneral, transferWorkspaceOwnership, updateWorkspaceGeneral, workspaceDeletionImpact, workspaceTransferTargets, type WorkspaceDeletion, type WorkspaceDeletionImpact, type WorkspaceGeneral, type WorkspaceTransferTarget } from '@/lib/workspace-admin/general'
import type { UpdateWorkspaceInput } from '@/lib/workspace-admin/general-input'
import { archivedBots, removeMember, takeOverBot, type AssetTransfer, type MemberRemoval } from '@/lib/workspace-admin/members'
import { envExact } from '@/lib/env/server'

const COOKIE = 'mikka-workspace'

function withSettingsActor<T>(
  workspaceId: string | undefined,
  work: (actor: Awaited<ReturnType<typeof currentWorkspaceActor>>) => Promise<T>,
): Promise<ActionResult<T>> {
  return workspaceAction(async () => work(await currentWorkspaceActor(workspaceId)))
}

/** 常规 as the viewer sees it: values for everyone, `canEdit` for admins. */
export async function getWorkspaceGeneral(workspaceId?: string): Promise<ActionResult<WorkspaceGeneral & { canEdit: boolean; canTransfer: boolean; personal: boolean }>> {
  return withSettingsActor(workspaceId, async actor => {
    const details = await readWorkspaceGeneral(actor.userId, actor.workspaceId)
    if (details.personal) details.name = renameGeneratedWorkspace(details.name, await getLocale(), actor.name)?.slice(0, 120) ?? details.name
    return details
  })
}

/** S-I: what deleting the workspace removes. Admins only. */
export async function getWorkspaceDeletionImpact(workspaceId?: string): Promise<ActionResult<WorkspaceDeletionImpact>> {
  return withSettingsActor(workspaceId, actor => workspaceDeletionImpact(actor.userId, actor.workspaceId))
}

/**
 * 设置 › 工作区 › 常规: name, URL slug (the old one keeps redirecting) and icon. Admins only.
 * `workspaceId` is the workspace the settings page shows; without it the current one.
 */
async function updateWorkspaceBody(input: UpdateWorkspaceInput, workspaceId?: string): Promise<ActionResult<WorkspaceGeneral>> {
  return withSettingsActor(workspaceId, async actor => updateWorkspaceGeneral(actor.userId, actor.workspaceId, input, auditRequestContext(await headers())))
}

/** 转让工作区: the members who could take over. Owner only (see lib/workspace-admin/general.ts mayTransfer). */
export async function getWorkspaceTransferTargets(workspaceId?: string): Promise<ActionResult<WorkspaceTransferTarget[]>> {
  return withSettingsActor(workspaceId, actor => workspaceTransferTargets(actor.userId, actor.workspaceId))
}

/** 转让工作区 to another active member; a member is promoted to admin. */
async function transferWorkspaceBody(toUserId: string, workspaceId?: string): Promise<ActionResult<{ owner: WorkspaceTransferTarget }>> {
  return withSettingsActor(workspaceId, async actor => {
    const { owner } = await transferWorkspaceOwnership(actor.userId, actor.workspaceId, toUserId, auditRequestContext(await headers()))
    return { owner }
  })
}

/**
 * 删除工作区. `confirmName` must equal the workspace name. The caller's
 * current-workspace cookie moves to their next workspace (or is cleared);
 * other members fall back to their first remaining workspace on their next
 * request, because the cookie only ever selects among active memberships.
 */
async function deleteWorkspaceBody(id: string, confirmName: string): Promise<ActionResult<WorkspaceDeletion>> {
  return withSettingsActor(undefined, async actor => {
    const result = await deleteWorkspaceData(actor.userId, id, confirmName)
    const store = await cookies()
    if (result.nextWorkspaceId) {
      store.set(COOKIE, result.nextWorkspaceId, { httpOnly: true, sameSite: envExact('NODE_ENV', 'development') ? 'none' : 'lax', secure: true, path: '/', maxAge: 31536000 })
    } else store.delete(COOKIE)
    return result
  })
}

/**
 * 移除成员 from the current workspace. `memberId` is the member's user id.
 * `transferTo` (optional) hands their bots in this workspace to another member.
 */
async function removeWorkspaceMemberBody(memberId: string, options: { transferTo?: string } = {}): Promise<ActionResult<MemberRemoval>> {
  return withSettingsActor(undefined, async actor => {
    const { label: _label, ...removed } = await removeMember(actor.userId, actor.workspaceId, memberId, options.transferTo, auditRequestContext(await headers()))
    return removed
  })
}

/** Bot 与 Agents › 已暂停: bots of people who left or were suspended, for admins (§8.3). */
export async function listArchivedBots(workspaceId?: string): Promise<ActionResult<{ bots: { id: string; name: string; color: string; shape: string }[] }>> {
  return withSettingsActor(workspaceId, async actor => ({
    bots: (await archivedBots(actor.userId, actor.workspaceId)).map(({ id, name, color, shape }) => ({ id, name, color, shape })),
  }))
}

/** 接管: the bot becomes the admin's own and runs on the admin's resources. */
async function takeOverArchivedBotBody(botId: string, workspaceId?: string): Promise<ActionResult<AssetTransfer>> {
  return withSettingsActor(workspaceId, actor => takeOverBot(actor.userId, actor.workspaceId, botId))
}

// Money, permissions, credentials and deletion: the session is read from the database, not the cookie cache.
export async function updateWorkspace(...args: Parameters<typeof updateWorkspaceBody>) { return withFreshSession(() => updateWorkspaceBody(...args)) }
export async function transferWorkspace(...args: Parameters<typeof transferWorkspaceBody>) { return withFreshSession(() => transferWorkspaceBody(...args)) }
export async function deleteWorkspace(...args: Parameters<typeof deleteWorkspaceBody>) { return withFreshSession(() => deleteWorkspaceBody(...args)) }
export async function removeWorkspaceMember(...args: Parameters<typeof removeWorkspaceMemberBody>) { return withFreshSession(() => removeWorkspaceMemberBody(...args)) }
export async function takeOverArchivedBot(...args: Parameters<typeof takeOverArchivedBotBody>) { return withFreshSession(() => takeOverArchivedBotBody(...args)) }

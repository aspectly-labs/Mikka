'use server'

import { pool } from '@/lib/db'
import { readOnce } from '@/lib/db/read-once'
import { withDatabaseOperation } from '@/lib/db/egress-sample'
import { currentRoute } from '@/lib/tracing/labels'
import { ExecutionSettings } from '@/lib/execution-settings'
import { requireUser } from '@/lib/issue-access'
import { changeOrder, checkOrderQuota, orderView, type OrderChange, type OrderView } from '@/lib/model-order'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { ownerSettingsChanged } from '@/lib/live/lists'
import { settingsWorkspaceAction, type SettingsActionResult } from '@/lib/workspace-admin/settings-action'

// 设置 › 模型与订阅 › 优先使用的模型 and 运行位置 (decision 2026-11-02-1400): the
// signed-in person's own list in the workspace the page shows.

async function scope(workspaceId?: string) {
  const user = await requireUser()
  const context = await loadWorkspaceContext(workspaceId || undefined, user)
  return { ownerId: user.id, workspaceId: context.workspace.id }
}

export async function getModelOrder(workspaceId?: string): Promise<SettingsActionResult<OrderView>> {
  return withDatabaseOperation(currentRoute() ?? '/actions/settings/model-order', () => readModelOrder(workspaceId))
}

async function readModelOrder(workspaceId?: string): Promise<SettingsActionResult<OrderView>> {
  return settingsWorkspaceAction(async () => {
    const target = await scope(workspaceId)
    // Missing models are discovered once per revision; optional metadata never blocks a valid catalogue.
    await new ExecutionSettings(pool).ensureCatalogues(target, undefined, undefined, { codexPriority: true, deferOptional: true })
    // After that write: the view's repeated key, policy and device reads run once.
    const view=await orderView(readOnce(pool),target)
    const {hostedTaskEnabled}=await import('@/lib/cloud-computer/sponsored-task')
    return hostedTaskEnabled(target.workspaceId) ? {...view,sponsoredTasksAvailable:true as const} : view
  })
}

/** Checks a currently allowed subscription; its owner is derived server-side. */
export async function checkModelOrderQuota(connectionId: string, workspaceId?: string): Promise<SettingsActionResult<OrderView>> {
  return settingsWorkspaceAction(async () => {
    const target = await scope(workspaceId)
    const view = await checkOrderQuota(pool, target, connectionId)
    await ownerSettingsChanged(pool, target.ownerId)
    return view
  })
}

/**
 * 刷新模型: asks one of the person's own connected subscriptions for its models again. A model it no longer reports
 * stays in 优先使用的模型, marked unavailable (modelGone). Count only reported models available here.
 */
export async function refreshSubscriptionModels(connectionId: string, workspaceId?: string): Promise<SettingsActionResult<{ view: OrderView; models: number }>> {
  return settingsWorkspaceAction(async () => {
    const target = await scope(workspaceId)
    const discovered = await new ExecutionSettings(pool).refreshSubscriptionCatalogue(target.ownerId, connectionId)
    await ownerSettingsChanged(pool, target.ownerId)
    const view = await orderView(readOnce(pool), target)
    const available = new Set(view.candidates
      .filter(({ source }) => source.kind === 'subscription' && source.connectionId === connectionId)
      .map(candidate => candidate.model))
    return { view, models: discovered.filter(id => available.has(id)).length }
  })
}

/** One change (add, remove, reorder, 运行位置); the page gets the list back as saved. */
export async function changeModelOrder(change: OrderChange, workspaceId?: string): Promise<SettingsActionResult<OrderView>> {
  return settingsWorkspaceAction(async () => {
    const target = await scope(workspaceId)
    await changeOrder(pool, target, change)
    await ownerSettingsChanged(pool, target.ownerId)
    return orderView(readOnce(pool), target)
  })
}

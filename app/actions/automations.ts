'use server'

import type { z } from 'zod'
import { ActionFailureError, runAction } from '@/lib/action-error'
import type { ActionResult } from '@/lib/action-result'
import { actingContext } from '@/lib/activity-actor'
import { currentWorkspaceActor } from '@/lib/workspace-admin/current'
import { isActionErrorCode } from '@/lib/workspace-admin/action'
import { WorkspaceError } from '@/lib/workspace-access'
import { ScheduleError, type scheduleListInput, type webhookBatchListInput, type webhookBatchInput, type Command, type Definition } from '@/lib/schedules/contract'
import type { AutomationHistory, AutomationList, AutomationUsage, AutomationView, CancelledAutomationRun, WebhookBatchClosure, WebhookBatchPage } from '@/lib/schedules/automation-view'

type Versioned = { scheduleId: string; version: number }

async function automationActor(workspaceId?: string) {
  try { return await currentWorkspaceActor(workspaceId) } catch (error) {
    if (error instanceof WorkspaceError) throw new ActionFailureError(isActionErrorCode(error.code) ? error.code : 'generic', undefined, undefined, { cause: error })
    throw error
  }
}

/**
 * 自动化: the page's commands. Every one goes through the schedules' one writer, `executeScheduleCommand`, as the
 * signed-in person in the workspace they have open, with that workspace's Coordinator as the chat that gets the run
 * reports. Who may list, pause, cancel, update, resume and run is the store's rule, unchanged.
 */
async function command<T>(input: Command, workspaceId?: string, finish?: (workspaceId: string, result: T) => Promise<T>): Promise<ActionResult<T>> {
  return runAction(async () => {
    // A Bot acting for the person names their message instead (schedule tools); only a person uses this page.
    if (actingContext.getStore()) throw new ActionFailureError('authRequired')
    const actor = await automationActor(workspaceId)
    const [{ chatBotId }, { executeScheduleCommand }] = await Promise.all([import('@/lib/coordinator/coordinator-bot'), import('@/lib/schedules/runtime')])
    const coordinator = await chatBotId(actor.userId, null, actor.workspaceId, { backfill: false })
    try {
      const result = await executeScheduleCommand(actor.userId, coordinator, undefined, input, { direct: true }) as T
      return finish ? await finish(actor.workspaceId, result) : result
    } catch (error) {
      if (error instanceof ScheduleError) throw new ActionFailureError(isActionErrorCode(error.code) ? error.code : 'generic', undefined, undefined, { cause: error })
      throw error
    }
  })
}

/** 创建者: each row's creator as the workspace's member list names them, with their picture (members only read their own workspace). */
async function withCreators(workspaceId: string, list: AutomationList): Promise<AutomationList> {
  const owners = [...new Set(list.schedules.flatMap(row => row.run_as_user_id ? [row.owner_id, row.run_as_user_id] : [row.owner_id]))]
  if (!owners.length) return list
  const [{ workspacePool }, { pool }] = await Promise.all([import('@/lib/workspace-db'), import('@/lib/db')])
  // Members live in the workspace database, accounts (and their pictures) in Mikka's: two reads, no cross-database join.
  const [members, accounts] = await Promise.all([
    workspacePool.query<{ userId: string; name: string }>('SELECT "userId",name FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=ANY($2::text[])', [workspaceId, owners]),
    pool.query<{ id: string; image: string | null }>('SELECT id,image FROM "user" WHERE id=ANY($1::text[])', [owners]),
  ])
  const names = new Map(members.rows.map(row => [row.userId, row.name]))
  // A picture only for someone still a member, as the name.
  const images = new Map(accounts.rows.filter(row => names.has(row.id)).map(row => [row.id, row.image]))
  return { ...list, schedules: list.schedules.map(row => ({ ...row, owner_name: names.get(row.owner_id) ?? null, owner_image: images.get(row.owner_id) ?? null,
    ...(row.run_as_user_id ? { run_as_name: names.get(row.run_as_user_id) ?? null } : {}) })) }
}
/** The workspace's automations, newest first; `cursor` continues a page; `owner` and `trigger` are 我的 and 定时. */
export async function listAutomations(input: Omit<z.output<typeof scheduleListInput>, 'scheduleId' | 'limit'>, workspaceId?: string): Promise<ActionResult<AutomationList>> {
  return command<AutomationList>({ ...input, action: 'list' }, workspaceId, withCreators)
}

/** One automation, or `automation: null` when it is not visible here. */
export async function getAutomation(scheduleId: string, workspaceId?: string): Promise<ActionResult<{ automation: AutomationView | null }>> {
  const result = await command<AutomationList>({ action: 'list', scheduleId }, workspaceId, withCreators)
  return 'error' in result && result.error ? result : { automation: (result as AutomationList).schedules[0] ?? null }
}

/** Its runs, newest first. Only its creator and owners or admins see each run's result and task. */
export async function automationHistory(scheduleId: string, workspaceId?: string): Promise<ActionResult<AutomationHistory>> {
  return command({ action: 'history', scheduleId }, workspaceId)
}

export async function automationBatches(input: z.output<typeof webhookBatchListInput>, workspaceId?: string): Promise<ActionResult<WebhookBatchPage>> {
  const { scheduleId, limit = 20, cursor, status } = input
  return command({ action: 'history', scheduleId, batches: { limit, cursor, status } }, workspaceId)
}

export async function flushAutomationBatch(input: z.infer<typeof webhookBatchInput>, workspaceId?: string): Promise<ActionResult<WebhookBatchClosure>> {
  return command({ ...input, action: 'flush_batch' }, workspaceId)
}

export async function cancelAutomationBatch(input: z.infer<typeof webhookBatchInput>, workspaceId?: string): Promise<ActionResult<WebhookBatchClosure>> {
  return command({ ...input, action: 'cancel_batch' }, workspaceId)
}

/** 用量: runs and, for the creator and owners/admins, what the tasks it made spent, per day in its own time zone. */
export async function automationUsage(input: { scheduleId: string; days?: number }, workspaceId?: string): Promise<ActionResult<AutomationUsage>> {
  return command({ ...input, action: 'usage' }, workspaceId)
}

export async function createAutomation(input: { requestId: string; definition: Definition }, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView; replayed: boolean }>> {
  return command({ ...input, action: 'create' }, workspaceId)
}

export async function updateAutomation(input: Versioned & { definition: Definition }, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView }>> {
  return command({ ...input, action: 'update' }, workspaceId)
}

export async function pauseAutomation(input: Versioned, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView }>> {
  return command({ ...input, action: 'pause' }, workspaceId)
}

export async function resumeAutomation(input: Versioned, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView }>> {
  return command({ ...input, action: 'resume' }, workspaceId)
}

/** 接手: an owner or admin makes another person's automation theirs; it runs as them from now on. */
export async function takeOverAutomation(input: Versioned, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView }>> {
  return command({ ...input, action: 'take_over' }, workspaceId)
}

/** Runs as: who each run acts, is billed and posts as; null is the creator. A person can name only themselves. */
export async function setAutomationRunAs(input: Versioned & { userId: string | null }, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView }>> {
  return command({ ...input, action: 'run_as' }, workspaceId)
}

/** Webhook 地址: a new secret URL key for the automation, returned once; the previous URL stops working. */
export async function automationWebhookKey(input: Versioned, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView; key: string }>> {
  return command({ ...input, action: 'webhook_key' }, workspaceId)
}

/** 置顶: the signed-in person's own pin. */
export async function pinAutomation(input: { scheduleId: string; pinned: boolean }, workspaceId?: string): Promise<ActionResult<{ pinned: boolean }>> {
  return command({ ...input, action: 'pin' }, workspaceId)
}

/** 文件夹和标签: the workspace's folder and tags for an automation (its creator or an owner/admin). */
export async function organizeAutomation(input: { scheduleId: string; folder: string | null; tags: string[] }, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView }>> {
  return command({ ...input, action: 'organize' }, workspaceId)
}

export async function deleteAutomation(input: Versioned, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView }>> {
  return command({ ...input, action: 'delete' }, workspaceId)
}

export async function restoreAutomation(input: Versioned, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView }>> {
  return command({ ...input, action: 'restore' }, workspaceId)
}

/** The original terminal cancellation. */
export async function cancelAutomation(input: Versioned): Promise<ActionResult<{ schedule: AutomationView }>> {
  return command({ ...input, action: 'cancel' })
}

export async function cancelAutomationRun(input: Versioned & { runId: string }, workspaceId?: string): Promise<ActionResult<CancelledAutomationRun>> {
  return command({ ...input, action: 'cancel_run' }, workspaceId)
}

/** 立即运行: one run now. The same `requestId` never starts a second one. */
export async function runAutomationNow(input: Versioned & { requestId: string }, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView; replayed: boolean }>> {
  return command({ ...input, action: 'run_now' }, workspaceId)
}

/** Duplicate to: a copy in this or another workspace of the person's, checked there; `cleared` names what it could not keep. */
export async function duplicateAutomation(input: { scheduleId: string; targetWorkspaceId: string; requestId: string }, workspaceId?: string): Promise<ActionResult<{ schedule: AutomationView; cleared: string[]; replayed: boolean }>> {
  return command({ ...input, action: 'duplicate' }, workspaceId)
}

import 'server-only'
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db, pool } from '@/lib/db'
import { runPolicyStopSQL, notifyStoppedPolicyRuns, type StoppedPolicyRun } from '@/lib/run-policy-stop'
import { agentRuns, bots } from '@/lib/db/schema'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { requireWorkspace, WorkspaceError, type WorkspaceTransaction } from '@/lib/workspace-access'
import { workspaceDb } from '@/lib/workspace-db'
import { releasePaymentDesignation } from '@/lib/payment-designation'
import { stopRunsUsingSubscriptions } from '@/lib/personal-policy'
import { stopRunsUsingApiKeys } from '@/lib/model-api-key-runs'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { enqueueWorkspaceAudit } from '@/lib/audit/delivery'
import type { MainTransaction } from './general'
import { botListChanged, ownerListChanged, workspaceListChanged } from '../live/lists'

export interface AssetTransfer {
  /** Bots handed to the new owner. */
  bots: number
}

/** The new owner must be another active member of the same workspace. */
export async function transferOnSuspend(tx: WorkspaceTransaction, workspaceId: string, fromUserId: string, toUserId: string) {
  z.string().min(1).max(200).parse(toUserId)
  if (toUserId === fromUserId) throw new WorkspaceError('workspaceTransferTargetInvalid')
  const [target] = await tx.select({ userId: workspaceMembers.userId }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, toUserId), eq(workspaceMembers.status, 'active'))).limit(1)
  if (!target) throw new WorkspaceError('workspaceTransferTargetInvalid')
  await db.transaction(main => transferBots(main, workspaceId, fromUserId, toUserId, undefined, tx))
}

/**
 * Hands every bot `fromUserId` owns in the workspace to `toUserId`.
 * The bot keeps its id, chats, threads and finished background tasks.
 * Rows bound to the old owner (cloud desktops, cloud runtimes, computer run
 * bindings) are removed and recreated for the new owner on first use. The
 * agent-kit history is immutable and keyed by its owner, so it is removed too:
 * the bot continues on the built-in definition for its new owner.
 * Refused while any of those bots is still working.
 */
export async function transferBots(tx: MainTransaction, workspaceId: string, fromUserId: string | null, toUserId: string, only?: string[], notificationExecutor: object = tx): Promise<AssetTransfer> {
  // A null owner (「待接管」, the owner deleted their account) is only ever taken over one bot at a time.
  if (fromUserId === null && !only) throw new Error('transferBots needs explicit bots for a null owner')
  const ownedBy = fromUserId === null ? isNull(bots.ownerId) : eq(bots.ownerId, fromUserId)
  const owned = await tx.select({ id: bots.id, name: bots.name }).from(bots)
    .where(and(eq(bots.workspaceId, workspaceId), ownedBy, ...(only ? [inArray(bots.id, only)] : []))).for('update')
  if (!owned.length) return { bots: 0 }
  const ids = owned.map(bot => bot.id)
  const [busyRun] = await tx.select({ id: agentRuns.id }).from(agentRuns)
    .where(and(inArray(agentRuns.botId, ids), inArray(agentRuns.status, [...UNFINISHED_RUN_STATUSES]))).limit(1)
  const busyTask = await tx.execute<{ id: string }>(sql`select id from bot_subagents where "botId" in ${ids} and status in ('queued', 'running', 'needs_you') limit 1`)
  if (busyRun || busyTask.rows.length) throw new WorkspaceError('botTransferBusy')
  const names = owned.map(bot => bot.name.toLowerCase())
  const clash = await tx.execute<{ id: string }>(sql`select id from bots where "workspaceId" = ${workspaceId} and "ownerId" = ${toUserId} and lower(name) in ${names} limit 1`)
  if (clash.rows.length) throw new WorkspaceError('botTransferNameConflict')
  await tx.execute(sql`delete from bot_desktops where "botId" in ${ids}`)
  // The runtime's hidden agents stay: their threads' history points at them (agent_runs cascade). They give up
  // their name, so the next owner of this bot, the previous one included, can make its own (bot-runtime.ts).
  await tx.execute(sql`update agents a set name = a.name || ' · ' || a.id::text, "updatedAt" = now()
    from bot_cloud_runtimes x where x."agentId" = a.id and x."botId" in ${ids}`)
  await tx.execute(sql`delete from bot_cloud_runtimes where "botId" in ${ids}`)
  const detached = await tx.execute<{ runId: string }>(sql`delete from computer_run_bindings where "botId" in ${ids} returning "runId"`)
  if (detached.rows.length) (await import('../coding-workspace/review-sessions'))
    .reviewSessionsRevoked(notificationExecutor, { runIds: detached.rows.map(row => row.runId) }, 'run_changed')
  await tx.execute(sql`delete from agent_kit_heads where bot_id in ${ids}`)
  // A bot handed over runs on its new owner's resources, never on the previous owner's credentials.
  // A default chat route belongs to the old owner, not to the transferred Bot.
  await tx.execute(sql`update coordinator_bots set "botId"=null where "ownerId"=${fromUserId} and "workspaceId"=${workspaceId} and "botId" in ${ids}`)
  await tx.update(bots).set({ ownerId: toUserId, defaultProfileId: null, defaultPlannerId: null, defaultReviewerId: null, archivedAt: null, updatedAt: new Date() })
    .where(and(inArray(bots.id, ids), eq(bots.workspaceId, workspaceId), ownedBy))
  // The Bot's access policy follows its owner, so the new owner can manage and share it and the old one no longer can.
  await tx.execute(sql`select set_config('mikka.acl_actor',${toUserId},true),set_config('mikka.acl_source','bot_transfer',true)`)
  await tx.execute(sql`update resource_access_policies set "ownerId"=${toUserId} where kind='bot' and id in ${ids} and "ownerId" is distinct from ${toUserId}`)
  for (const id of ids) await botListChanged(tx, id)
  if (fromUserId) await ownerListChanged(tx, fromUserId, ['thread_list', 'task_run_list', 'bot_chat_list'])
  await workspaceListChanged(tx, workspaceId, ['bot_list'])
  return { bots: ids.length }
}

/**
 * §8.3 (decision 2026-10-31-2225): when someone leaves a team or is suspended,
 * their API key shares, Skill shares and credit share leave
 * with them and their bots there pause until an
 * admin takes one over. Runs on their subscriptions there are stopped at once, and
 * the machine receives a stop through its control channel. New admissions and
 * background credential renewals check the current share and membership.
 */
export async function releaseDepartingMember(workspaceId: string, userId: string) {
  // Suspension fences under the membership lock. Repeat after commit for outbox retries.
  await (await import('../coding-workspace/review-sessions')).revokeReviewSessions(pool, { workspaceId, ownerId: userId }, 'membership_changed')
  // A card they designated keeps paying through its grace period; admins see when it stops (计费).
  await releasePaymentDesignation(workspaceId, userId)
  await db.transaction(async main => {
    await main.execute(sql`delete from personal_skill_workspace_shares g using personal_skills s where g.skill_id=s.id and s.user_id=${userId} and g.workspace_id=${workspaceId}`)
    // Their own account on the workspace's "member" MCP servers goes with them; every use also checks membership.
    await main.execute(sql`delete from workspace_mcp_oauth o using workspace_mcp_servers s where o.server_id=s.id and s.workspace_id=${workspaceId} and o.user_id=${userId}`)
    // Their credits stop paying for the team at once (lib/credit-shares.ts).
    await main.execute(sql`delete from workspace_credit_shares where "userId" = ${userId} and "workspaceId" = ${workspaceId}`)
    const archived = await main.update(bots).set({ archivedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(bots.workspaceId, workspaceId), eq(bots.ownerId, userId), isNull(bots.archivedAt))).returning({ id: bots.id })
    for (const { id } of archived) await botListChanged(main, id)
    const stopped = await main.execute<StoppedPolicyRun>(runPolicyStopSQL({ kind: 'workspace', workspaceId, ownerId: userId }))
    notifyStoppedPolicyRuns(main, stopped.rows)
  })
  // Runs there on their subscription stop now, including other members' bots they had shared it with.
  await stopRunsUsingSubscriptions(pool, { ownerId: userId, workspaceId })
  // Their runs there on their own API keys stop. The workspace's own keys stay the workspace's,
  // whoever added them (decision 2026-11-27-1740).
  await stopRunsUsingApiKeys(pool, { ownerId: userId, workspaceId })
  // Every run there that lost its authority (theirs, and others' on Bots handed over) stops now (decision 2026-11-17-2215).
  await (await import('@/lib/run-authority-stop')).stopRunsWithoutAuthority({ workspaceId })
}

/** Reactivation brings a suspended member's own bots back; their subscription stays unshared until they share it again. */
export async function restoreReturningMember(workspaceId: string, userId: string) {
  const restored = await db.update(bots).set({ archivedAt: null, updatedAt: new Date() }).where(and(eq(bots.workspaceId, workspaceId), eq(bots.ownerId, userId))).returning({ id: bots.id })
  for (const { id } of restored) await botListChanged(db, id)
}

/** Active owners archive their own bots (lib/bot-lifecycle.ts); that is not §8.3 takeover. */
async function activeMemberIds(tx: WorkspaceTransaction, workspaceId: string) {
  const rows = await tx.select({ userId: workspaceMembers.userId }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.status, 'active')))
  return new Set(rows.map(row => row.userId))
}

/** An admin takes over a paused bot of someone who left, was suspended or deleted their account (null owner); it then runs on the admin's own resources. */
export async function takeOverBot(actorId: string, workspaceId: string, botId: string): Promise<AssetTransfer> {
  z.uuid().parse(botId)
  const transfer = await workspaceDb.transaction(async tx => {
    const { membership } = await requireWorkspace(tx, workspaceId, actorId, true)
    return db.transaction(async main => {
      const [bot] = await main.select({ ownerId: bots.ownerId, name: bots.name }).from(bots)
        .where(and(eq(bots.id, botId), eq(bots.workspaceId, workspaceId), isNotNull(bots.archivedAt))).for('update').limit(1)
      if (!bot) throw new WorkspaceError('botNotFound')
      // A still-active member's own archive is theirs to restore; takeover is for departed, suspended, or null owners.
      if (bot.ownerId && bot.ownerId !== actorId && (await activeMemberIds(tx, workspaceId)).has(bot.ownerId)) {
        throw new WorkspaceError('botNotFound')
      }
      await enqueueWorkspaceAudit(tx, { workspaceId, actor: { type: 'user', id: actorId, name: membership.name }, action: 'bot.taken_over', target: { type: 'bot', id: botId, label: bot.name } })
      if (bot.ownerId === actorId) {
        await main.update(bots).set({ archivedAt: null, updatedAt: new Date() }).where(eq(bots.id, botId))
        await botListChanged(main, botId)
        return { bots: 1 }
      }
      return transferBots(main, workspaceId, bot.ownerId, actorId, [botId], tx)
    })
  })
  // A new owner changes the runs' execution identity; those runs stop now.
  await (await import('@/lib/run-authority-stop')).stopRunsWithoutAuthority({ botId })
  return transfer
}

/** Paused bots of people who left, were suspended, or deleted their account; not an active member's own archive. */
export async function archivedBots(actorId: string, workspaceId: string) {
  return workspaceDb.transaction(async tx => {
    await requireWorkspace(tx, workspaceId, actorId, true)
    const active = await activeMemberIds(tx, workspaceId)
    const rows = await db.select({ id: bots.id, name: bots.name, color: bots.color, shape: bots.shape, ownerId: bots.ownerId, archivedAt: bots.archivedAt })
      .from(bots).where(and(eq(bots.workspaceId, workspaceId), isNotNull(bots.archivedAt))).orderBy(bots.name)
    return rows.filter(row => !row.ownerId || !active.has(row.ownerId))
  })
}

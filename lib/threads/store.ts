import { randomUUID } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { agentRuns, bots, coordinatorBots, issues, threads } from '@/lib/db/schema'
import {
  assertThreadCreation,
  assertThreadReparenting,
  type BotBindingTarget,
  type ThreadKind,
} from './invariants'

export type ThreadDb = Pick<NodePgDatabase<Record<string, never>>, 'select' | 'insert' | 'update'>

export type ThreadRecord = typeof threads.$inferSelect

async function readBotBindingTarget(db: ThreadDb, botId: string): Promise<BotBindingTarget | null> {
  const [row] = await db
    .select({
      id: bots.id,
      workspaceId: bots.workspaceId,
      environmentId: bots.environmentId,
      coordinatorBotId: coordinatorBots.botId,
    })
    .from(bots)
    .leftJoin(coordinatorBots, eq(coordinatorBots.botId, bots.id))
    .where(eq(bots.id, botId))
    .limit(1)

  if (!row) return null
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    environmentId: row.environmentId ?? null,
    isCoordinator: row.coordinatorBotId !== null,
  }
}

export async function createThread(
  db: ThreadDb,
  input: {
    id?: string
    workspaceId: string
    ownerId?: string | null
    kind?: ThreadKind
    botId?: string | null
    environmentId?: string | null
    issueId?: string | null
    title?: string | null
  },
): Promise<ThreadRecord> {
  const kind: ThreadKind = input.kind ?? 'work'
  const botId = input.botId ?? null
  const environmentId = input.environmentId ?? null
  const targetBot = botId ? await readBotBindingTarget(db, botId) : null
  if (botId && !targetBot) {
    throw Object.assign(new Error('thread_bot_not_found'), { code: 'thread_bot_not_found' })
  }
  assertThreadCreation({
    workspaceId: input.workspaceId,
    kind,
    environmentId,
    bot: targetBot,
  })
  if (input.issueId) {
    const [issue] = await db
      .select({ id: issues.id, workspaceId: issues.workspaceId })
      .from(issues)
      .where(and(eq(issues.id, input.issueId), eq(issues.workspaceId, input.workspaceId)))
      .limit(1)
    if (!issue) {
      throw Object.assign(new Error('thread_issue_workspace_mismatch'), { code: 'thread_issue_workspace_mismatch' })
    }
  }
  const id = input.id ?? randomUUID()
  const [created] = await db
    .insert(threads)
    .values({
      id,
      workspaceId: input.workspaceId,
      ownerId: input.ownerId ?? null,
      kind,
      botId,
      environmentId,
      issueId: input.issueId ?? null,
      title: input.title ?? null,
    })
    .returning()
  return created!
}

export async function ensureBotHomeThread(
  db: ThreadDb,
  input: { workspaceId: string; ownerId?: string | null; botId: string; title?: string | null },
): Promise<ThreadRecord | null> {
  const targetBot = await readBotBindingTarget(db, input.botId)
  if (!targetBot) {
    throw Object.assign(new Error('thread_bot_not_found'), { code: 'thread_bot_not_found' })
  }
  const environmentId = targetBot.isCoordinator ? null : targetBot.environmentId
  assertThreadCreation({
    workspaceId: input.workspaceId,
    kind: 'bot_home',
    environmentId,
    bot: targetBot,
  })
  const ownerId = input.ownerId ?? null
  const [created] = await db
    .insert(threads)
    .values({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      ownerId,
      kind: 'bot_home',
      botId: input.botId,
      environmentId,
      title: input.title ?? null,
    })
    .onConflictDoNothing()
    .returning()
  if (created) return created

  // The Bot Home uniqueness key is a database concern. This writer works
  // with both key shapes during rollout, and never returns another owner's Home.
  const [existing] = await db.select().from(threads).where(and(
    eq(threads.botId, input.botId),
    eq(threads.workspaceId, input.workspaceId),
    eq(threads.kind, 'bot_home'),
    ownerId === null ? isNull(threads.ownerId) : eq(threads.ownerId, ownerId),
  )).limit(1)
  return existing ?? null
}

export async function reparentWorkThread(
  db: ThreadDb,
  input: { threadId: string; workspaceId: string; targetBotId: string | null },
): Promise<ThreadRecord> {
  const [existing] = await db
    .select()
    .from(threads)
    .where(and(eq(threads.id, input.threadId), eq(threads.workspaceId, input.workspaceId)))
    .limit(1)
  if (!existing) {
    throw Object.assign(new Error('thread_not_found'), { code: 'thread_not_found' })
  }
  const targetBot = input.targetBotId ? await readBotBindingTarget(db, input.targetBotId) : null
  if (input.targetBotId && !targetBot) {
    throw Object.assign(new Error('thread_bot_not_found'), { code: 'thread_bot_not_found' })
  }
  assertThreadReparenting({
    thread: {
      workspaceId: existing.workspaceId,
      kind: existing.kind,
      botId: existing.botId,
      environmentId: existing.environmentId,
    },
    targetBot,
  })
  const [updated] = await db
    .update(threads)
    .set({ botId: input.targetBotId, updatedAt: new Date() })
    .where(and(eq(threads.id, input.threadId), eq(threads.workspaceId, input.workspaceId)))
    .returning()
  return updated!
}

export async function attachRunToThread(
  db: ThreadDb,
  input: { runId: string; workspaceId: string; threadId: string },
): Promise<boolean> {
  const [thread] = await db
    .select({ id: threads.id })
    .from(threads)
    .where(and(eq(threads.id, input.threadId), eq(threads.workspaceId, input.workspaceId)))
    .limit(1)
  if (!thread) {
    throw Object.assign(new Error('run_thread_workspace_mismatch'), { code: 'run_thread_workspace_mismatch' })
  }
  const updated = await db
    .update(agentRuns)
    .set({ threadId: input.threadId })
    .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.workspaceId, input.workspaceId), isNull(agentRuns.threadId)))
    .returning({ id: agentRuns.id })
  return updated.length > 0
}

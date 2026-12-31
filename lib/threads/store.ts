import { randomUUID } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { ActionFailureError } from '../action-error'
import { bots, issues, threads, type ThreadKind } from '@/lib/db/schema'
import { assertThreadCreation, type BotBindingTarget } from './invariants'

type ThreadDb = Pick<NodePgDatabase<Record<string, never>>, 'select' | 'insert'>

type ThreadRecord = typeof threads.$inferSelect

async function readBotBindingTarget(
  db: ThreadDb, botId: string, home?: { ownerId: string; workspaceId: string },
): Promise<BotBindingTarget | null> {
  const query = db
    .select({
      workspaceId: bots.workspaceId,
      environmentId: bots.environmentId,
    })
    .from(bots)
    .where(and(eq(bots.id, botId), home ? and(eq(bots.ownerId, home.ownerId),
      eq(bots.workspaceId, home.workspaceId), isNull(bots.archivedAt)) : undefined))
    .limit(1)
  const [row] = await (home ? query.for('share', { of: bots }) : query)

  return row ?? null
}

/** Called inside admission after replay checks. Existing attempts inherit the
 * locked source binding. */
export async function admitWorkThread(db: ThreadDb, input: {
  workspaceId: string
  ownerId: string
  issueId: string | null
  botId: string | null
  environmentId: string | null
  source?: { threadId: string | null }
  threadIntake?: boolean
}): Promise<string> {
  if (input.source) {
    if (!input.source.threadId) throw new ActionFailureError('threadCannotContinue')
    return input.source.threadId
  }
  // An issue created by the Foreman was attached under the same admission
  // transaction. The client never supplies a thread to the worker queue.
  if (input.threadIntake && input.issueId && input.botId && input.environmentId) {
    const [bound, other] = await db.select({ id: threads.id }).from(threads).where(and(
      eq(threads.workspaceId, input.workspaceId), eq(threads.ownerId, input.ownerId),
      eq(threads.kind, 'work'), eq(threads.botId, input.botId), eq(threads.environmentId, input.environmentId),
      eq(threads.issueId, input.issueId), isNull(threads.archivedAt),
    )).limit(2).for('update')
    if (other) throw new ActionFailureError('threadReplaced')
    if (bound) return bound.id
  }
  const bot = input.botId ? await readBotBindingTarget(db, input.botId) : null
  const environmentId = input.environmentId ?? bot?.environmentId ?? null
  const thread = await insertThread(db, { ...input, environmentId }, bot)
  return thread.id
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
    createdAt?: Date
    updatedAt?: Date
  },
): Promise<ThreadRecord> {
  const targetBot = input.botId ? await readBotBindingTarget(db, input.botId) : null
  return insertThread(db, input, targetBot)
}

async function insertThread(db: ThreadDb, input: Parameters<typeof createThread>[1], targetBot: BotBindingTarget | null) {
  const kind: ThreadKind = input.kind ?? 'work'
  const botId = input.botId ?? null
  const environmentId = input.environmentId ?? null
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
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
    })
    .returning()
  return created!
}

export async function ensureBotHomeThread(
  tx: ThreadDb,
  input: { workspaceId: string; ownerId: string; botId: string; title?: string | null },
): Promise<ThreadRecord | null> {
  // The caller's APP transaction holds the current owner until this write;
  // a chat event admitted before a transfer never creates a former-owner Home.
  const targetBot = await readBotBindingTarget(tx, input.botId, input)
  if (!targetBot) return null
  const environmentId = targetBot.environmentId
  assertThreadCreation({
    workspaceId: input.workspaceId,
    kind: 'bot_home',
    environmentId,
    bot: targetBot,
  })
  const [created] = await tx
    .insert(threads)
    .values({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      ownerId: input.ownerId,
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
  const [existing] = await tx.select().from(threads).where(and(
    eq(threads.botId, input.botId),
    eq(threads.workspaceId, input.workspaceId),
    eq(threads.kind, 'bot_home'),
    eq(threads.ownerId, input.ownerId),
  )).limit(1)
  return existing ?? null
}

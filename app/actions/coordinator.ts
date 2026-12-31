'use server'

import { singleFlight } from '@/lib/single-flight'
import { withDatabaseOperation } from '@/lib/db/egress-sample'
import { ownerListRead } from '@/lib/live/list-read-server'
import { readRevisions } from '@/lib/live/revision-read'
import { withReadOnlyPolicyObservation } from '@/lib/desktop-rpc/read-batch-context'
import type { ListLiveRead } from '@/lib/live/list-read'

import { cookies, headers } from '@/lib/server-runtime/headers'
import { storedLocale } from '@mikka/protocol/locale-cookie'
import { z } from 'zod'
import { ActionFailureError, runAction } from '@/lib/action-error'
import type { ActionResult } from '@/lib/action-result'
import { auth } from '@/lib/auth'
import { db, pool } from '@/lib/db'
import { ExecutionSettings } from '@/lib/execution-settings'
import { resolveBotModelChoice } from '@/lib/bot-model-choice'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { userMessageEvent } from '@/lib/coordinator-events'
import { chatVersionState, chatView, citationSources, type ChatView } from '@/lib/coordinator/store'
import * as chatStore from '@/lib/coordinator/store'
import { refreshChatMetadata, type UnchangedChat } from '@/lib/coordinator/chat-poll'
import { and, eq, sql } from 'drizzle-orm'
import { chatBotId, type openChatBotId } from '@/lib/coordinator/coordinator-bot'
import { bots } from '@/lib/db/schema'
import { coordinatorEnabled } from '@/lib/coordinator/wake'
import { coordinatorWelcome } from '@/lib/agent-welcome'
import { handoffSuggestionToCoordinator } from '@/lib/suggestions/handoff'
import { cacheReadAction } from '@/lib/cache-read-action'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { enterprisePrincipal } from '@/lib/enterprise/principal'

async function getUser() {
  const session = await auth.api.getSession({ headers: await headers() })
  if (!session?.user) throw new ActionFailureError('authRequired')
  return { ...session.user, [enterprisePrincipal]: { kind: 'session' as const, sessionId: session.session.id } }
}

async function getUserId(): Promise<string> {
  return (await getUser()).id
}

/** `botId` is the chat's bot row, the Coordinator's included. */
export type CoordinatorChat = ChatView & { deviceTurn?: {threadId:string;attemptId:string}; botId: string; enabled: boolean; version?: string; after?: number; baseCursor?: number; metadataRefresh?: boolean; live?: ListLiveRead }

const botIdSchema = z.uuid().nullable()

/**
 * The bot whose chat this is: `botId` if it is one of the person's, or their
 * Coordinator's bot row when the caller names none (the Coordinator's entry
 * in the bot list).
 */
async function ownBot(user: Parameters<typeof openChatBotId>[0], botId: string | null | undefined): Promise<{ id: string; name: string; coordinator: boolean; workspaceId: string }> {
  const userId = user.id
  const parsed = botIdSchema.safeParse(botId ?? null)
  if (!parsed.success) throw new ActionFailureError('validationGeneric')
  // No bot named: the Coordinator of the workspace the person has open.
  const context = await loadWorkspaceContext(undefined, user)
  const id = await chatBotId(userId, parsed.data, context.workspace.id)
  const [bot] = await db.select({ id: bots.id, name: bots.name, workspaceId: bots.workspaceId, coordinator: sql<boolean>`exists (select 1 from coordinator_bots cb where cb."botId" = ${bots.id})` })
    .from(bots).where(and(eq(bots.id, id), eq(bots.ownerId, userId), eq(bots.workspaceId, context.workspace.id))).limit(1)
  if (!bot) throw new ActionFailureError('botNotFound')
  return bot
}

/** ownBot has already authorized the actor in this persisted bot workspace.
 * Match the writer's tenant channel without resolving a different personal home. */
async function beginBotChatRead(ownerId: string, bot: { id: string; workspaceId: string }) {
  const scope = { ownerId, workspaceId: bot.workspaceId }
  return { scope, revisions: await readRevisions([{ kind: 'bot_chat', id: bot.id }]) }
}

type ChatContinuation = NonNullable<ChatView['continuation']> & { sourceIds?: string[]; artifactIds?: string[] }

/**
 * The chat for a poll that already shows version `known`: only its live state
 * when nothing in the conversation changed, the whole chat otherwise.
 */
export async function pollCoordinatorChat(botId: string | null = null, known?: string, continuation?: ChatContinuation): Promise<CoordinatorChat | UnchangedChat> {
  return withDatabaseOperation('/actions/coordinator/poll', () => readCoordinatorChat(botId, known, continuation))
}

/** Expected authorization failures cross the Server Action boundary as codes,
 * so a local cache can erase them instead of retaining data under a redacted
 * production exception. The established reader and cursor stay unchanged. */
export async function syncCoordinatorChat(botId: string | null = null, known?: string, continuation?: ChatContinuation): Promise<ActionResult<{ chat: CoordinatorChat | UnchangedChat }>> {
  return cacheReadAction(async () => ({ chat: await pollCoordinatorChat(botId, known, continuation) }))
}

async function readCoordinatorChat(botId: string | null, known?: string, continuation?: ChatContinuation): Promise<CoordinatorChat | UnchangedChat> {
  // Each request is authorized on its own: the session and its ownership of this bot.
  const user = await getUser()
  const bot = await ownBot(user, botId)
  const enabled = await withReadOnlyPolicyObservation(() => coordinatorEnabled(user.id, bot.id))
  // Before the chat: a push at this revision or below is already in what follows.
  const begun = await beginBotChatRead(user.id, bot)
  const { expiries, observedAt, ...current } = await chatVersionState(user.id, 200, bot.id, { enabled })
  // The bot's tenant channel says when to read again; a lease running out is the one change with no write.
  const live = await ownerListRead(user.id, expiries, observedAt, begun)
  // The entrypoint validated the cursor. Share the transcript only, then
  // reauthorize each reader's own cards below, even on an unchanged poll.
  const shared = await singleFlight([
    '/actions/coordinator/poll', user.id, bot.workspaceId, bot.id, enabled, current.version, known,
    continuation?.after, continuation?.cursor, continuation?.prefix,
  ], async (): Promise<CoordinatorChat | UnchangedChat> => {
    if (known === current.version) return { unchanged: true, ...current, botId: bot.id, enabled, working: enabled && current.working, live }
    // A write can land between the compact poll and this read. The body and
    // its version must come from the same snapshot. The live watermark stays
    // anchored before the read so a joining poll cannot skip a later event.
    const chat = await chatStore.chatUpdate(user.id, bot.id, continuation, { enabled, versionLimit: 200 })
    return { ...chat, botId: bot.id, enabled, working: enabled && chat.working, live }
  })
  // This stays outside the flight, after awaiting it: cited task and artifact
  // access may have changed while another request was reading the transcript.
  let readSources = false
  const refreshed = await refreshChatMetadata(shared, continuation, async ({ sourceIds, artifactIds }) => {
    readSources = sourceIds.length > 0
    const { artifactSummaries } = await import('@/lib/artifacts/store')
    const [sources, artifacts] = await Promise.all([
      citationSources({ ...user, [tokenWorkspace]: bot.workspaceId }, sourceIds.map(id => `[[issue:${id}]] [[run:${id}]]`)),
      artifactSummaries({ ...user, [tokenWorkspace]: bot.workspaceId }, artifactIds),
    ])
    return { sources, artifacts }
  })
  // A source refresh also runs for unchanged polls. Reauthorize this exact
  // Bot after the provider wait before returning any retained chat payload.
  if (readSources) {
    const current = await ownBot(user, bot.id)
    if (current.workspaceId !== bot.workspaceId) throw new ActionFailureError('botNotFound')
  }
  if (!refreshed.working) return refreshed
  const { pool } = await import('@/lib/db')
  const {rows:[deviceTurn]}=await pool.query<{threadId:string;attemptId:string}>(`SELECT f.thread_id AS "threadId", f.attempt_id AS "attemptId"
    FROM factory_thread_turns f JOIN threads t ON t.id=f.thread_id AND t.kind='bot_home' AND t.archived_at IS NULL
      AND t.bot_id=f.bot_id AND t.workspace_id=f.workspace_id AND t.owner_id=f.owner_id
    WHERE f.owner_id=$1 AND f.bot_id=$2 AND f.workspace_id=$3 AND f.home_event_id=f.attempt_id
      AND f.execution_device_id IS NOT NULL AND f.outcome IS NULL`,[user.id,bot.id,bot.workspaceId])
  return deviceTurn ? { ...refreshed, deviceTurn } : refreshed
}

/** A bounded older page overlaps the first rendered item, preserving multi-step reply grouping. The app's pages are
 * `CHAT_FIRST_PAGE` long; at most 200. */
export async function coordinatorHistory(botId: string | null, through: number, limit = 200): Promise<ChatView> {
  z.number().int().min(0).parse(through)
  z.number().int().min(1).max(200).parse(limit)
  return withDatabaseOperation('/actions/coordinator/history', async () => {
    const user = await getUser()
    const bot = await ownBot(user, botId)
    return chatView(user.id, limit, bot.id, { through })
  })
}

/**
 * An empty chat asks its bot for a welcome, the Coordinator's included: a
 * greeting and one question about where to start. Once only: nothing happens
 * when the chat already has messages or anything waiting.
 */
export async function welcomeCoordinator(botId: string | null = null): Promise<ActionResult<{ queued: boolean; reason?: 'modelRequired' }>> {
  return runAction(async () => {
    const session = await auth.api.getSession({ headers: await headers() })
    if (!session?.user) throw new ActionFailureError('authRequired')
    const bot = await ownBot(session.user, botId)
    if (!await coordinatorEnabled(session.user.id, bot.id)) return { queued: false }
    const chat = await chatView(session.user.id, 1, bot.id)
    if (chat.items.length || chat.working || chat.error) return { queued: false }
    const scope = { ownerId: session.user.id, workspaceId: bot.workspaceId }
    const choice = await resolveBotModelChoice(pool, new ExecutionSettings(pool), scope, bot.id)
    if (choice.kind === 'none') return { queued: false, reason: 'modelRequired' }
    const jar = await cookies()
    const locale = storedLocale((name) => jar.get(name)?.value) ?? 'zh-CN'
    const event = userMessageEvent(session.user.id, coordinatorWelcome(session.user.name ?? '', locale, bot.name), { botId: bot.id })
    await recordCoordinatorEvent(db, { ...event, payload: { ...event.payload, source: 'coordinator_welcome' } })
    return { queued: true }
  })
}

/** 停止 in a chat: the turn working there ends, keeping what its reply had said, marked 已停止. */
export async function stopCoordinatorTurn(botId: string | null = null): Promise<ActionResult<{ stopped: boolean }>> {
  return runAction(async () => {
    const user = await getUser()
    const bot = await ownBot(user, botId)
    const { stopChatTurn } = await import('@/lib/coordinator/stop-turn')
    return { stopped: await stopChatTurn(user.id, bot.id) }
  })
}

/** 重试 on a failed reply: the same turn again, once per click; the chat shows its normal working state. */
export async function retryCoordinatorTurn(botId: string | null = null): Promise<ActionResult<{ queued: true } | { queued: false; reason: 'unavailable' | 'working' | 'nothingToRetry' | 'accountUnavailable' }>> {
  return runAction(async () => {
    const session = await auth.api.getSession({ headers: await headers() })
    if (!session?.user) throw new ActionFailureError('authRequired')
    const bot = await ownBot(session.user, botId)
    if (!await coordinatorEnabled(session.user.id, bot.id)) return { queued: false as const, reason: 'unavailable' as const }
    return (await import('@/lib/eve/retry')).retryEveTurn(session.user.id,bot.id,await headers())
  })
}

/**
 * A tapped 建议 card goes to the Coordinator at once, with no composer step
 * (R-21): the message is the card itself, which the chat draws as the same
 * card and the Coordinator reads as the task. What came from the source app
 * stays quoted inside the card (lib/suggestions/card.ts), never loose in the
 * message. Sending and taking the card off 建议 commit together; with no
 * Coordinator to read it, nothing is sent and the card stays.
 */
export async function sendSuggestion(suggestionId: string): Promise<ActionResult<{ queued: true }>> {
  return runAction(async () => handoffSuggestionToCoordinator(await getUserId(), suggestionId))
}

/** Unified `/` commands for an Eve Bot / Coordinator chat (#3333). */
export async function getBotCommands(botId: string | null = null) {
  const user = await getUser()
  await ownBot(user, botId)
  const { readBotAvailableCommands } = await import('@/lib/thread-commands')
  return readBotAvailableCommands(pool, user.id)
}

import type { PoolClient } from 'pg'
import type { HostedRuntimeSnapshot } from '@/lib/subscription-model-snapshot'
import type { DecisionExecution } from './decide'
import { GroupJudgmentPendingError, type CorrectionInput, type CorrectionJudgment } from './group-correction'
import { groupCopy } from './group-copy'
import { GROUP_MAX_RESPONDERS, type GroupDecisionRetain } from './group-decision-chain'
import { addsNothing, followUpInstructions, UnknownMentionError, type GroupDelegation, type GroupMessage, type GroupRoute, type GroupTaskReference, type RoutingCorrection, type RoutingMember } from './group-routing'

export type GroupReply = {
  text: string
  mentions: string[]
  privateTo?: string | null
  /** Host-only: the id this reply is published under, chosen before its generation so its usage names it (lib/usage-turn-ref.ts). */
  messageId?: string
  /** Host-only receipt from Factory, never accepted from chat model output. */
  taskReceipt?: { taskId: string | null; issueId: string; runId: string | null; requestEpoch: string | null; outcome: 'succeeded' | 'blocked' | 'stopped'; reportTiming: 'now' | 'on_completion' }
}

export type GroupRuntime = {
  agents(ownerId: string, ids: string[], client: PoolClient): Promise<RoutingMember[]>
  bots?(ownerId: string, workspaceId: string, ids: string[], client: PoolClient): Promise<RoutingMember[]>
  prepareBot?(actor: RoutingMember, scope: { ownerId: string; workspaceId: string }, client: PoolClient): Promise<HostedRuntimeSnapshot>
  authorized(workspaceId: string, userId: string): Promise<boolean>
  route(message: GroupMessage, members: RoutingMember[], leadId: string | null, corrections: RoutingCorrection[], retain?: GroupDecisionRetain): Promise<GroupRoute>
  /** Production classifies the action even for an explicit @mention; member selection stays constrained. */
  routeMention?: GroupRuntime['route']
  contribution?(message: GroupMessage, member: RoutingMember, earlier: readonly { author: string; text: string }[]): Promise<{ contribute: boolean; execution?: DecisionExecution }>
  tasks?(scope: { userId: string; workspaceId: string; conversationId: string }, client: PoolClient): Promise<GroupTaskReference[]>
  delegate?(scope: { userId: string; workspaceId: string; conversationId: string; messageId: string; reporter: RoutingMember; text: string; delegation: GroupDelegation }, client: PoolClient): Promise<GroupReply>
  correction(input: CorrectionInput): Promise<CorrectionJudgment>
  generate(agent: RoutingMember, input: { message: GroupMessage; earlier: { author: string; text: string }[]; followUp: string; members: RoutingMember[]; ask?: string; privatePeer?: RoutingMember; modelRuntime?: HostedRuntimeSnapshot; signal?: AbortSignal; attachmentContext?: { userId: string; conversationId: string } }): Promise<GroupReply>
}

/** 停止 in a group: the turn's error once a member stopped it; it keeps the replies already posted and is never replayed. */
export const GROUP_TURN_STOPPED = 'stopped'
/** How often a generation checks whether the turn was stopped when no stop push is available. */
const STOP_CHECK_MS = 1000
/** Slow fallback for best-effort subscriptions or a failed reliable-push read. */
const DEFAULT_STOP_FALLBACK_MS = 15_000

export type GroupGenerationCounts = { started: number; settled: number; aborted: number }

/** Counts the host's awaited generator, not a remote provider's billing or I/O. */
export async function trackGroupGeneration<T>(counts: GroupGenerationCounts, signal: AbortSignal | undefined, generate: () => Promise<T>): Promise<T> {
  counts.started++
  try { return await generate() }
  finally { counts.settled++; if (signal?.aborted) counts.aborted++ }
}

/** Only a successfully closed worker can attest that its awaited work ended. */
export async function closeGroupTurnSession(
  session: { isLost(): boolean; close(): Promise<void> },
  scope: { conversationId: string; messageId?: string },
  counts: GroupGenerationCounts,
  log: (line: string) => void = line => console.info(line),
  now: () => number = Date.now,
) {
  const sessionLost = session.isLost()
  await session.close()
  if (!scope.messageId || !counts.started) return
  try {
    log(JSON.stringify({ event: 'group_turn_terminal', conversationId: scope.conversationId, messageId: scope.messageId,
      started: counts.started, settled: counts.settled, aborted: counts.aborted, sessionLost, endedAt: now() }))
  } catch {
    // boundary-fallback: terminal diagnostic logger failure must never replace the worker's result or original error
  }
}

/** Runs `work` with a signal that aborts once `stopped()` says the turn was
 * stopped. Only a latched listener on the held session, including its loss
 * notification, is reliable. It reads on pushes alone unless a read fails;
 * a successful read clears that temporary fallback. Other subscriptions keep
 * STOP_FALLBACK_MS, and no subscription keeps STOP_CHECK_MS. */
export async function untilStopped<T>(
  stopped: () => Promise<boolean>,
  options: { subscribe?: (wake: () => void) => () => void; reliable?: boolean; resubscribe?: () => Promise<((wake: () => void) => () => void) | undefined>; every?: number },
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  let reliable = !!options.subscribe && options.reliable === true
  let subscribed = !!options.subscribe
  let checking = false, again = false, closed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let extraUnsub: (() => void) | undefined
  const clearFallback = () => { clearInterval(timer); timer = undefined }
  const startFallback = () => {
    if (!closed && !controller.signal.aborted && timer === undefined)
      timer = setInterval(check, options.every ?? (reliable || options.subscribe ? DEFAULT_STOP_FALLBACK_MS : STOP_CHECK_MS))
  }
  // A missing or dropped listener is retried on every read and once at setup.
  // Once it is back, the read right below is the catch-up: the stop flag is
  // latched state, so a single bounded read covers the outage window. The
  // listener counts as reliable only after that read succeeds — a failed
  // catch-up keeps the one-second cadence instead of dropping to fifteen.
  let attaching: Promise<void> | undefined
  let relatched = false
  const attach = () => attaching ??= (async () => {
    try {
      if (subscribed || !options.resubscribe) return
      const sub = await options.resubscribe().catch(() => {
        // boundary-fallback: LISTEN resubscribe failure keeps 1-second stop polling cadence until next retry
        return undefined
      })
      if (sub && !closed && !controller.signal.aborted) {
        subscribed = true
        relatched = true
        extraUnsub = sub(check)
      }
    } finally { attaching = undefined }
  })()
  const check = () => {
    if (closed || controller.signal.aborted) return
    if (checking) { again = true; return }
    checking = true
    void (async () => {
      try {
        if (!subscribed) await attach()
        if (closed) return
        const yes = await stopped()
        if (closed) return
        if (relatched) reliable = true
        if (reliable || yes) clearFallback()
        if (yes) controller.abort(new Error(GROUP_TURN_STOPPED))
      } catch {
        if (reliable) startFallback()
      } finally {
        checking = false
        if (again) { again = false; check() }
      }
    })()
  }
  const unsubscribe = options.subscribe?.(check) ?? (() => {})
  if (!reliable) startFallback()
  if (!subscribed && options.resubscribe) void attach().then(() => check())
  try { return await work(controller.signal) }
  finally { closed = true; again = false; clearFallback(); unsubscribe(); extraUnsub?.() }
}

type GroupRoundsIo = {
  eligible(): Promise<RoutingMember[]>
  /** 停止: true once the turn was stopped; no further reply is generated. */
  stopped?(): Promise<boolean>
  chatUnavailableText?(): Promise<string>
  generate: GroupRuntime['generate']
  contribution?: GroupRuntime['contribution']
  delegate?(reporter: RoutingMember, delegation: GroupDelegation): Promise<GroupReply>
  publish(id: string, reply: GroupReply): Promise<boolean>
  publishPrivate?(senderId: string, recipientId: string, reply: GroupReply): Promise<boolean>
  status(id: string | null, outcome?: 'succeeded' | 'failed'): Promise<void>
}

async function runPrivateExchange(
  initialSender: RoutingMember,
  initialRecipientId: string,
  initialReply: GroupReply,
  message: GroupMessage,
  remainingRounds: number,
  deadline: number,
  io: GroupRoundsIo,
): Promise<boolean> {
  if (!io.publishPrivate) throw new Error('group_private_writer_unavailable')
  const privateEarlier: { author: string; text: string }[] = []
  let sender = initialSender, recipientId = initialRecipientId, privateReply = initialReply
  for (let privateRound = 0; privateRound < remainingRounds; privateRound++) {
    const peers = await io.eligible(), recipient = peers.find(a => a.id === recipientId)
    if (!recipient || !peers.some(a => a.id === sender.id)) break
    if (privateReply.privateTo && privateReply.privateTo !== recipientId || privateReply.mentions.some(id => id !== recipientId)) {
      throw new Error('group_private_peer_mismatch')
    }
    if (!await io.publishPrivate(sender.id, recipientId, privateReply)) break
    privateEarlier.push({ author: sender.name, text: privateReply.text })
    if (privateRound + 1 >= remainingRounds) break
    if (Date.now() > deadline) throw new Error('group_generation_budget_exceeded')
    if (await io.stopped?.()) return true
    await io.status(recipientId)
    let privateOutcome: 'succeeded' | 'failed' = 'failed'
    try {
      privateReply = await io.generate(recipient, {
        message, earlier: [...privateEarlier],
        members: peers.map(({ id, name, description }) => ({ id, name, description })),
        followUp: followUpInstructions(privateEarlier), privatePeer: sender,
      })
      privateOutcome = 'succeeded'
    } finally { await io.status(null, privateOutcome) }
    if (!privateReply.text.trim() || addsNothing(privateReply.text)) break
    recipientId = sender.id; sender = recipient
  }
  return false
}

/** Pure serial round engine, shared by the real adapter and scripted CI. */
export async function runGroupRounds(route: GroupRoute, message: GroupMessage, io: GroupRoundsIo, deadline = Date.now() + 220000) {
  if (route.action === 'ignore' || route.action === 'observe') {
    if (route.responders.length) throw new GroupJudgmentPendingError()
    return
  }
  if (route.action === 'delegate') {
    if (route.responders.length !== 1 || !route.delegation || !io.delegate) throw new GroupJudgmentPendingError()
    if (await io.stopped?.()) return
    const reporter = (await io.eligible()).find(member => member.id === route.responders[0])
    if (!reporter) throw Error('group_actor_no_longer_authorized')
    const reply = await io.delegate(reporter, route.delegation)
    if (reply.text.trim() && !await io.stopped?.()) await io.publish(reporter.id, reply)
    return
  }
  let next = route.responders
  const earlier: { author: string; text: string }[] = []
  for (let round = 0; round < GROUP_MAX_RESPONDERS && next.length; round++) {
    const follow = new Set<string>()
    for (const id of new Set(next)) {
      if (await io.stopped?.()) return
      if (Date.now() > deadline) throw new Error('group_generation_budget_exceeded')
      const current = await io.eligible()
      const agent = current.find(a => a.id === id)
      if (!agent) continue
      if (agent.chatAvailable === false) {
        const reply = { text: await io.chatUnavailableText?.() ?? groupCopy('zh-CN').chatUnavailable, mentions: [] }
        if (await io.publish(id, reply)) earlier.push({ author: agent.name, text: reply.text })
        continue
      }
      // Decide before paying for a second answer. The generation marker remains a final output guard.
      const directTarget = round === 0 && route.by === 'mention' && message.mentions.includes(id)
      if (earlier.length && !directTarget && io.contribution && !(await io.contribution(message, agent, earlier)).contribute) continue
      await io.status(id)
      let reply: GroupReply
      let outcome: 'succeeded' | 'failed' = 'failed'
      try {
        reply = await io.generate(agent, {
          message, earlier: [...earlier], members: current,
          followUp: route.action === 'clarify' ? 'Ask only for the essential missing information. Never ask for permission. Do not claim execution has started.' : followUpInstructions(earlier),
          ask: route.by === 'lead' ? route.ask : undefined,
        })
        outcome = 'succeeded'
      } finally { await io.status(null, outcome) }
      const known = new Set(current.map(a => a.id))
      if (reply.mentions.some(mention => !known.has(mention))) throw new UnknownMentionError(reply.mentions.filter(mention => !known.has(mention)))
      if (!reply.text.trim() || addsNothing(reply.text)) continue
      if (reply.privateTo) {
        if (reply.privateTo === id || !known.has(reply.privateTo)) throw new UnknownMentionError([reply.privateTo])
        // Private transcripts never become public round context or mentions.
        if (await runPrivateExchange(agent, reply.privateTo, reply, message, GROUP_MAX_RESPONDERS - round, deadline, io)) return
        continue
      }
      if (!await io.publish(id, reply)) continue
      earlier.push({ author: agent.name, text: reply.text })
      for (const mention of reply.mentions) follow.add(mention)
    }
    next = [...follow]
  }
}

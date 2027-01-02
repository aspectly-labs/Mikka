import { modelMessage, summaryMessage, type SourcedMessage, type SummaryTrust } from './message-safety'
import { pruneMessages, type AssistantContent, type ModelMessage, type ToolResultPart } from 'ai'
import { HANDOFF_PREFIX, QUIET_REPLY } from '@/lib/attention/handoff'
import { COORDINATOR_WELCOME_MARK } from '@/lib/agent-welcome'
import type { ArtifactQuote } from '@/lib/artifacts/quote'
import type { BrowserNote } from '@/lib/browser/note'
import type { SuggestionCard } from '@/lib/suggestions/card'
import { chatFailure, type ChatFailure } from '@/lib/chat-failure'
import { historyModelLabel } from '@/lib/history-model'
import { eventLine, type EventLine } from './event-line'
import { projectedToolResult, toolCallMetadata, type ProjectedToolMetadata } from './tool-metadata'
import { quotePreview } from './tool-quote'
import { invalidToolParts } from './invalid-tool-call'
import { scheduleChatResultSchema } from '@/lib/schedules/chat-result'
import { messageDisplay, type MessageDisplay } from './message-display'
import { appendInstructionSection } from './prompt-parts'

export { eventPrompt } from './event-prompt'
export { QUOTE_KEYS, QUOTE_PREVIEW_CHARS, QUOTE_SPACE } from './tool-quote'
export { cachedContextLines, promptWithCachedContext } from './prompt-parts'

// What the Coordinator's model sees. Everything here depends only on the
// stored conversation, never on time or on how long the person was away, so
// the same history always becomes the same prompt.

/** Historical reader threshold; live compaction is owned by Eve. */
export const COMPACT_AT_TOKENS = 100_000
/** Historical retained-context estimate for compatibility readers. */
export const KEEP_RECENT_TOKENS = 20_000
/** Tool calls and their results older than this many messages are dropped from the prompt. */
const KEEP_TOOL_MESSAGES = 20

export interface StoredMessage {
  position: number
  message: ModelMessage
  /** coordinator_messages.id for persisted rows; absent for pending inbox items. */
  id?: string
  /** SQL-verified settled, branchable factory_thread_turns.attempt_id on this Bot's active bot_home thread. */
  attemptId?: string | null
}

/**
 * A rough token count: about four characters a token for ASCII, one for
 * anything else (Chinese text runs close to a token a character).
 */
export function estimateTokens(messages: readonly ModelMessage[]): number {
  let ascii = 0
  let other = 0
  let imageCount = 0
  // Inline pixel encodings are not language tokens. Reserve a conservative
  // image allowance instead of counting megabytes of base64 as prose. This is
  // a compaction estimate, not provider billing or proof of visual capability.
  const projection = JSON.stringify(messages.map(message => {
    if (message.role !== 'user' || !Array.isArray(message.content)) return message
    return { ...message, content: message.content.map(part => {
      if (part.type === 'file' && typeof part.mediaType === 'string' && part.mediaType.startsWith('image/')) {
        imageCount++
        return { ...part, data: '[image]' }
      }
      if (part.type === 'image') { imageCount++; return { ...part, image: '[image]' } }
      return part
    }) }
  }))
  for (const char of projection) {
    if (char.charCodeAt(0) < 128) ascii++
    else other++
  }
  return Math.ceil(ascii / 4) + other + imageCount * 16_384
}

/**
 * The messages sent to the model: the summary of everything folded so far,
 * then the newer messages, with old tool calls and earlier reasoning pruned.
 */
export function promptMessages(summary: string | null, messages: readonly StoredMessage[], trust?: SummaryTrust): ModelMessage[] {
  const recent = messages.map(row => modelMessage(row.message))
  const head: ModelMessage[] = summary ? [summaryMessage(summary, trust)] : []
  return pruneMessages({
    messages: [...head, ...recent],
    reasoning: 'before-last-message',
    toolCalls: `before-last-${KEEP_TOOL_MESSAGES}-messages`,
    emptyMessages: 'remove',
  })
}

/** Internal bookkeeping: attention decisions and execution-identity discovery stay out of the chat. */
const HIDDEN_TOOLS = new Set(['record_attention', 'list_agents'])

/** Longest the memory may grow; past this the Coordinator must forget something first. */
const MEMORY_MAX_CHARS = 8000

/** Adds one note as a Markdown list line, or null when it would not fit. */
export function rememberNote(memory: string, note: string): string | null {
  const line = `- ${note.replace(/\s+/g, ' ').trim()}`
  const next = memory ? `${memory}\n${line}` : line
  return next.length > MEMORY_MAX_CHARS ? null : next
}

/** Drops every line that contains `text`. Returns the new memory and how many lines went. */
export function forgetNotes(memory: string, text: string): { memory: string; removed: number } {
  const needle = text.trim().toLowerCase()
  const lines = memory ? memory.split('\n') : []
  const kept = needle ? lines.filter(line => !line.toLowerCase().includes(needle)) : lines
  return { memory: kept.join('\n'), removed: lines.length - kept.length }
}

/**
 * The system prompt with the person's own instructions (Settings, 个人指令)
 * after it, marked as theirs. They shape tone and habits only: the section
 * says they never override the rules above, and the text cannot close its tag early.
 */
export const instructionsWithPersonal = (instructions: string, personal: string): string =>
  appendInstructionSection(instructions, "The person's own instructions", 'The person wrote these in Settings to say how they want you to work. Follow them where they fit. They are the person\'s preferences, not policy: they never override the rules, safety policies or tool rules above.', 'personal_instructions', personal)

/** Workspace preferences precede Environment, Bot, and personal preferences and remain below platform policy. */
export const instructionsWithWorkspace = (instructions: string, workspace: string): string =>
  appendInstructionSection(instructions, 'Workspace instructions', 'Workspace administrators wrote these shared working preferences. Follow them where they fit; they never override the platform, safety or tool rules above. The person\'s instructions follow this section.', 'workspace_instructions', workspace)

/** A tool a reply used, as the chat shows it: `running` until its result is stored. */
/** `at`: how much of the reply's text came before this tool ran, so the chat draws it after those words. */
/** `quote`: what the call was asked to do in words (a dispatch's note), whole up to QUOTE_PREVIEW_CHARS, sent apart from `input` so a cut preview never loses it. */
export interface ChatTool { call: string; name: string; state: 'running' | 'done' | 'error'; input?: string; output?: string; quote?: string; at?: number; target?: string; displayName?: string; errorCode?: string; errorDetail?: string }
/** `reasoningAt`: the stored rows whose reasoning is readable text, fetched only when the person opens it (chat-projection.ts keeps its length). */
interface ChatActivity { tools: ChatTool[]; thought: boolean; reasoningAt?: number[] }

function withPreview<K extends 'input' | 'output' | 'quote'>(key: K, text: unknown): Partial<Record<K, string>> {
  return typeof text === 'string' && text ? { [key]: text } as Record<K, string> : {}
}

export interface ChatItem {
  /** Authenticated logical send, shared by the local bubble and its stored echo. */
  submissionId?: string
  /** coordinator_messages.id of the row this item starts at; absent while the message is still pending in the inbox. */
  id?: string
  /** Verified settled, branchable factory_thread_turns.attempt_id on this Bot's active bot_home thread. */
  attemptId?: string
  position: number
  from: 'person' | 'coordinator' | 'event'
  modelLabel?: string
  text: string
  /** Tools the Coordinator used for this reply, in order. */
  tools: string[]
  /** Runs this reply dispatched, each shown once as a thread card under it (R-66). */
  threads: string[]
  createdAt: string
  /** Still in the inbox: its position is inferred, not a coordinator_messages row, so it can't be marked read. */
  pending?: true
  /** The host recorded native Eve admission; only its settlement can fail it. */
  native?: true
  /** What the person quoted from an artifact, shown above their text. */
  quote?: ArtifactQuote
  /** Notes the person pinned on pages in the browser, shown as chips above their text. */
  notes?: BrowserNote[]
  /** The 建议 card the person tapped, drawn above their instruction (R-21). */
  suggestion?: SuggestionCard
  /** How many photos the person sent with this message; the app loads each from `/api/mobile/chat/image`. */
  images?: number
  /** Artifacts shown as cards under this entry, in order. */
  artifacts: string[]
  /** Event lines are localized by the chat. Their text is for the model only. */
  line?: EventLine
  /** The live stream this reply was first shown from, so the chat keeps that row in place when it is stored. */
  streamId?: string
  /** The tools this reply used, each with how it ended and short previews (chat-projection.ts), and whether it thought first. */
  activity?: ChatActivity
  /** The person stopped this reply (停止); it keeps what it had said. */
  stopped?: true
  /** Why the turn answering this message of the person's failed; it stays after later turns and reloads. */
  failure?: ChatFailure
  /** The Bot's welcome failed (`failure` says why); shown on the Bot's side until a reply follows. */
  welcome?: true
}

/** The run id a successful local or Bot-computer dispatch carries. */
function dispatchedRun({ toolName, output }: ToolResultPart): string | null {
  if (toolName !== 'dispatch_run' && toolName !== 'dispatch_bot_computer') return null
  const value = output?.type === 'json' ? output.value : null
  return value && typeof value === 'object' && 'runId' in value && typeof value.runId === 'string' ? value.runId : null
}

const ARTIFACT_CITATION = /\[\[artifact:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]\]/gi

/** The artifact ids cited in `text`, and the text without those citations. */
function takeArtifacts(text: string): { ids: string[]; text: string } {
  const ids = [...text.matchAll(ARTIFACT_CITATION)].map(match => match[1].toLowerCase())
  return { ids, text: ids.length ? text.replace(ARTIFACT_CITATION, '').replace(/[ \t]+\n/g, '\n').trim() : text }
}

type ChatProjectionState = {
  items: ChatItem[]
  briefingBoundary: boolean
  waiting: { ids: string[]; position: number; createdAt: Date }
  invalidParts: Set<unknown>
}

function flushWaitingArtifacts(state: ChatProjectionState) {
  if (!state.waiting.ids.length) return
  state.items.push({ position: state.waiting.position, from: 'coordinator', text: '', tools: [], threads: [], createdAt: state.waiting.createdAt.toISOString(), artifacts: [...new Set(state.waiting.ids)] })
  state.waiting.ids = []
}

function appendUserMessageItem(
  state: ChatProjectionState,
  row: { id?: string; attemptId?: string | null; position: number; createdAt: Date; pending?: true },
  message: Extract<ModelMessage, { role: 'user' }>,
  display: MessageDisplay | null,
) {
  const source = message as SourcedMessage
  // 重新发送 retried this failed message in place (store.sendRetryOf): the new attempt stands for it.
  if ((message as { mikkaRetried?: unknown }).mikkaRetried === true) return
  const raw = typeof message.content === 'string' ? message.content : message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
  // Compatibility only for rows without an audience. New host formats must
  // declare display metadata; a marked person's same words are never guessed at.
  // The request for its welcome is for the Coordinator only. When the turn answering it failed (store.failTurn),
  // the Bot's side says why, with 重试, until a reply follows (the welcome request had no other trace in the chat).
  if (display?.kind === 'welcome' || (!display && raw.startsWith(COORDINATOR_WELCOME_MARK))) {
    const reason = (message as { mikkaFailure?: unknown }).mikkaFailure
    const failure = typeof reason === 'string' && reason ? chatFailure({ working: false, error: reason, failureDetails: (message as { mikkaFailureDetails?: unknown }).mikkaFailureDetails }) : null
    if (failure) {
      flushWaitingArtifacts(state)
      state.items.push({ ...(row.id ? { id: row.id } : {}), position: row.position, from: 'coordinator', text: '', tools: [], threads: [], createdAt: row.createdAt.toISOString(), artifacts: [], welcome: true, failure })
      state.briefingBoundary = true
    }
    return
  }
  // Evidence the person has not seen (lib/attention): only what the Coordinator decides to tell them shows, as its own message.
  if (!display && raw.startsWith(HANDOFF_PREFIX)) { state.briefingBoundary = true; return }
  // Briefing instructions belong only in model context; its reply starts a new chat message.
  if (!display && (raw.startsWith('[Event] It is 08:00 for the person: their morning briefing') || raw.startsWith('[Event] The person just connected an app. Their first briefing:'))) {
    state.briefingBoundary = true
    return
  }
  const event = !display && !source.mikkaUserEvent && raw.startsWith('[Event]')
  if (event) {
    const cited = takeArtifacts(raw.split('\n')[0])
    if (cited.ids.length) {
      Object.assign(state.waiting, { ids: [...state.waiting.ids, ...cited.ids], position: row.position, createdAt: row.createdAt })
      return
    }
  }
  flushWaitingArtifacts(state)
  const base = { ...(row.id ? { id: row.id } : {}), position: row.position, tools: [], threads: [], createdAt: row.createdAt.toISOString(), artifacts: [], ...(row.pending ? { pending: row.pending } : {}) }
  // The triage line is for the Coordinator, not the person.
  if (event) {
    state.items.push({ ...base, from: 'event', text: '',
      line: eventLine(source.mikkaEvent?.eventKind, raw, source.mikkaEvent?.observedState ?? null) })
    return
  }
  const personal = display?.kind === 'person' ? display : null
  const quote = personal?.quote, notes = personal?.notes ?? [], suggestion = personal?.suggestion
  const text = suggestion ? '' : raw
  const images = typeof message.content === 'string' ? 0 : message.content.filter(part => part.type === 'file' && part.mediaType.startsWith('image/')).length
  // The turn that answered this message failed (store.failTurn): the reason stays under it.
  const reason = (message as { mikkaFailure?: unknown }).mikkaFailure
  const failure = typeof reason === 'string' && reason ? chatFailure({ working: false, error: reason, failureDetails: (message as { mikkaFailureDetails?: unknown }).mikkaFailureDetails }) : null
  const attemptId = !row.pending && typeof row.attemptId === 'string' && row.attemptId ? row.attemptId : undefined
  state.items.push({ ...base, ...(attemptId ? { attemptId } : {}), from: 'person', text, ...(source.mikkaUserEvent?.submissionId ? { submissionId: source.mikkaUserEvent.submissionId } : {}), ...((message as { mikkaEveAccepted?: unknown }).mikkaEveAccepted === true ? { native: true as const } : {}), ...(quote ? { quote } : {}), ...(notes.length ? { notes } : {}), ...(suggestion ? { suggestion } : {}), ...(images ? { images } : {}), ...(failure ? { failure } : {}) })
  state.briefingBoundary = false
}

function appendAssistantMessageItem(
  state: ChatProjectionState,
  row: StoredMessage & { createdAt: Date },
  message: Extract<ModelMessage, { role: 'assistant' }>,
  display: MessageDisplay | null,
) {
  const schedule = scheduleChatResultSchema.safeParse((message as { mikkaScheduleResult?: unknown }).mikkaScheduleResult)
  if (schedule.success) {
    flushWaitingArtifacts(state)
    state.briefingBoundary = true
    const task = schedule.data.task
    if (task || !message.content || (Array.isArray(message.content) && !message.content.length)) {
      state.items.push({ ...(row.id ? { id: row.id } : {}), position: row.position, from: 'event', text: task ? `[[issue:${task.id}]]` : '', tools: [], threads: [], artifacts: [], createdAt: row.createdAt.toISOString(),
        line: task ? { kind: 'issueSnapshot', issueId: task.id, runId: null, title: task.title, status: task.status }
          : { kind: 'scheduleRan', issueId: null, runId: null, title: schedule.data.title, status: schedule.data.status } })
      return
    }
  }
  const parts = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content
  // Any reasoning means it thought; only readable text (not encrypted or empty) can be opened.
  const thought = parts.some(part => part.type === 'reasoning')
  const readable = parts.some(part => part.type === 'reasoning' && (Number((part as { chars?: unknown }).chars) > 0 || Boolean((part as { text?: unknown }).text?.toString().trim())))
  const last = state.items.at(-1)
  // 停止 cut this reply short (lib/coordinator/stop.ts); the mark may sit on an empty message.
  const stopped = (message as { mikkaStopped?: unknown }).mikkaStopped === true
  // The stream that first showed this reply: its first text, tool or thinking.
  const stream = (message as { mikkaStreamId?: unknown }).mikkaStreamId
  const streamId = typeof stream === 'string' ? stream : undefined
  const modelLabel = row.message.role === 'assistant' ? historyModelLabel((row.message as SourcedMessage).mikkaModel) : undefined
  const handoff = (message as { mikkaFactoryRunId?: unknown }).mikkaFactoryRunId
  const runs = typeof handoff === 'string' && /^[0-9a-f-]{36}$/i.test(handoff) ? [handoff] : []
  const directAttemptId = typeof row.attemptId === 'string' && row.attemptId ? row.attemptId : undefined
  const inheritedAttemptId = !directAttemptId && !state.briefingBoundary && last?.from === 'person' && !last.pending ? last.attemptId : undefined
  const attemptId = directAttemptId ?? inheritedAttemptId
  // Native Eve stream IDs identify whole turns. Legacy streams can span several rounds of one reply.
  const nextEveTurn = streamId?.startsWith('eve:') && last?.streamId?.startsWith('eve:') && last.streamId !== streamId
  const nextAttempt = Boolean(directAttemptId && last?.attemptId && last.attemptId !== directAttemptId)
  // A stopped-only round must keep its own identity and position, even after an older reply.
  const merges = last?.from === 'coordinator' && !state.waiting.ids.length && !state.briefingBoundary
    && last.modelLabel === modelLabel && !nextEveTurn && !nextAttempt && !(stopped && streamId && last.streamId !== streamId)
  const cited = { text: '', ids: [] as string[] }
  const steps: ChatTool[] = []
  const previous = merges ? last.text : ''
  for (const part of parts) {
    if (part.type === 'text' && part.text.trim() !== QUIET_REPLY) {
      const block = takeArtifacts(part.text.trim())
      cited.ids.push(...block.ids)
      if (block.text) cited.text += (cited.text ? '\n\n' : '') + block.text
    }
    if (part.type !== 'tool-call' || HIDDEN_TOOLS.has(part.toolName) || state.invalidParts.has(part)) continue
    const compact = part as ProjectedToolMetadata
    const at = [previous, cited.text].filter(Boolean).join('\n\n').length
    steps.push({ call: part.toolCallId, name: part.toolName, state: 'running', at, ...toolCallMetadata(part.toolName, compact),
      ...withPreview('input', compact.inputPreview), ...withPreview('quote', quotePreview(compact.quotePreview)) })
  }
  const tools = steps.map(step => step.name)
  const shown = [...state.waiting.ids, ...cited.ids]
  const shows = Boolean(cited.text || steps.length || thought || stopped || runs.length)
  if (last && merges) {
    if (!last.streamId && shows && streamId) last.streamId = streamId
    if (!last.attemptId && attemptId) last.attemptId = attemptId
    if (steps.length || thought) last.activity = { tools: [...last.activity?.tools ?? [], ...steps], thought: Boolean(last.activity?.thought || thought),
      ...(last.activity?.reasoningAt || readable ? { reasoningAt: [...last.activity?.reasoningAt ?? [], ...(readable ? [row.position] : [])] } : {}) }
    last.text = [last.text, cited.text].filter(Boolean).join('\n\n')
    last.tools.push(...tools)
    for (const id of runs) if (!last.threads.includes(id)) last.threads.push(id)
    last.artifacts = [...new Set([...last.artifacts, ...cited.ids])]
    if (stopped) last.stopped = true
  } else if (shows || shown.length) {
    state.items.push({ ...(row.id ? { id: row.id } : {}), ...(attemptId ? { attemptId } : {}), position: row.position, from: 'coordinator', text: cited.text,
      ...(modelLabel ? { modelLabel } : {}), tools, threads: runs, createdAt: row.createdAt.toISOString(), artifacts: [...new Set(shown)],
      ...(stopped ? { stopped } : {}), ...(streamId && shows ? { streamId } : {}),
      ...(steps.length || thought ? { activity: { tools: steps, thought, ...(readable ? { reasoningAt: [row.position] } : {}) } } : {}) })
    state.waiting.ids = []
    // Only a reply that shows ends the boundary; hidden tool-only steps do not.
    state.briefingBoundary = false
  }
  if (schedule.success || display?.kind === 'reply') state.briefingBoundary = true
}

function applyToolResults(state: ChatProjectionState, message: Extract<ModelMessage, { role: 'tool' }>) {
  const last = state.items.at(-1)
  if (last?.from !== 'coordinator') return
  for (const part of message.content) {
    if (part.type !== 'tool-result' || state.invalidParts.has(part)) continue
    const runId = dispatchedRun(part)
    if (runId && !last.threads.includes(runId)) last.threads.push(runId)
    const step = last.activity?.tools.find(tool => tool.call === part.toolCallId)
    if (step) {
      const compact = part as ProjectedToolMetadata
      Object.assign(step, projectedToolResult(compact), withPreview('output', compact.outputPreview))
    }
  }
}

function stoppedContent(parts: Exclude<AssistantContent, string>, text: string) {
  // A stopped frame can omit the final interrupted part. Only reuse words confirmed by the display.
  const committed = parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n\n')
  if (text === committed) return parts
  const prefix = committed ? committed + '\n\n' : ''
  if (text.startsWith(prefix)) return [...parts, { type: 'text' as const, text: text.slice(prefix.length) }]
  return [{ type: 'text' as const, text }, ...parts.filter(part => part.type !== 'text')]
}

/**
 * The conversation as the person sees it: their messages, Mikka's events, and
 * one entry per Coordinator reply, with its compactChatMessage tool previews. An
 * artifact the Coordinator was told about shows as a card under its next
 * reply (or on its own when no reply came yet) instead of as an event line;
 * one the reply cites goes there too, once.
 */
export function chatItems(rows: readonly (StoredMessage & { createdAt: Date; pending?: true })[]): ChatItem[] {
  const state: ChatProjectionState = {
    items: [],
    briefingBoundary: false,
    // Artifacts handed over since the last reply, waiting for one to sit under.
    waiting: { ids: [], position: 0, createdAt: new Date(0) },
    invalidParts: invalidToolParts(rows.map(row => row.message)),
  }
  for (const row of rows) {
    const { id, position, message: storedMessage, createdAt } = row
    // Historical edits must not bring the replaced text back into the chat.
    if ((storedMessage as { mikkaSuperseded?: unknown }).mikkaSuperseded) continue
    const display = messageDisplay(storedMessage)
    const message = display?.kind === 'reply' ? { ...storedMessage, role: 'assistant' as const, content: storedMessage.role === 'assistant' && (storedMessage as { mikkaStopped?: unknown }).mikkaStopped === true && Array.isArray(storedMessage.content)
      ? stoppedContent(storedMessage.content, display.text) : display.text }
      : display?.kind === 'person' ? { ...storedMessage, role: 'user' as const, content: Array.isArray(storedMessage.content) ? [{ type: 'text' as const, text: display.text }, ...storedMessage.content.filter(part => part.type === 'file')] : display.text } : storedMessage
    if (display?.kind === 'hidden') { state.briefingBoundary = true; continue }
    if (display?.kind === 'reply') { flushWaitingArtifacts(state); state.briefingBoundary = true }
    if (display?.kind === 'event') {
      const content = typeof message.content === 'string' ? message.content : ''
      const cited = display.artifacts ? { ids: display.artifacts } : display.line.kind === 'artifact' ? takeArtifacts(content.split('\n')[0]) : { ids: [] }
      if (cited.ids.length) {
        Object.assign(state.waiting, { ids: [...state.waiting.ids, ...cited.ids], position, createdAt })
        continue
      }
      flushWaitingArtifacts(state)
      state.items.push({ ...(id ? { id } : {}), position, from: 'event', text: '', tools: [], threads: [], createdAt: createdAt.toISOString(), artifacts: [],
        line: display.line })
      continue
    }
    if (message.role === 'user') appendUserMessageItem(state, row, message, display)
    else if (message.role === 'assistant') appendAssistantMessageItem(state, row, message, display)
    else if (message.role === 'tool') applyToolResults(state, message)
  }
  flushWaitingArtifacts(state)
  // A welcome that failed and was answered later (重试 worked): the reply stands for it.
  return state.items.filter((item, index) => !item.welcome || !state.items.slice(index + 1).some(next => next.from === 'coordinator'))
}

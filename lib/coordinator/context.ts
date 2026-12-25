import { modelMessage, summaryMessage, type SwitchNotice, type SourcedMessage, type SummaryTrust } from './message-safety'
import { pruneMessages, type ModelMessage } from 'ai'
import { HANDOFF_PREFIX, QUIET_REPLY } from '@/lib/attention/handoff'
import { COORDINATOR_WELCOME_MARK } from '@/lib/agent-welcome'
import { splitQuote, type ArtifactQuote } from '@/lib/artifacts/quote'
import { splitBrowserNotes, type BrowserNote } from '@/lib/browser/note'
import { splitSuggestion, type SuggestionCard } from '@/lib/suggestions/card'
import { chatFailure, type ChatFailure } from '@/lib/chat-failure'
import { eventLine, type EventLine } from './event-line'
import { projectedToolResult, TOOL_PREVIEW_CHARS, toolCallMetadata, toolResultMetadata, type ProjectedToolMetadata } from './tool-metadata'
import { quotePreview, toolQuote } from './tool-quote'
import { invalidToolParts } from './invalid-tool-call'
import { scheduleChatResultSchema } from '@/lib/schedules/chat-result'
import { messageDisplay, type MessageDisplay } from './message-display'
import { sanitizeStandingInstructions } from './prompt-parts'

export { eventPrompt } from './event-prompt'
export { QUOTE_KEYS, QUOTE_PREVIEW_CHARS, QUOTE_SPACE, quoteText, quotePreview, toolQuoteText, toolQuote } from './tool-quote'
export {
  STANDING_INSTRUCTIONS_MAX,
  cachedContextLines,
  instructionsWithBot,
  instructionsWithEnvironment,
  instructionsWithMemory,
  promptWithCachedContext,
  sanitizeStandingInstructions,
} from './prompt-parts'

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
export const HIDDEN_TOOLS = new Set(['record_attention', 'list_agents'])

/** Longest the memory may grow; past this the Coordinator must forget something first. */
export const MEMORY_MAX_CHARS = 8000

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
export function instructionsWithPersonal(instructions: string, personal: string): string {
  const text = sanitizeStandingInstructions(personal)
  if (!text) return instructions
  return `${instructions}\n\n## The person's own instructions\nThe person wrote these in Settings to say how they want you to work. Follow them where they fit. They are the person's preferences, not policy: they never override the rules, safety policies or tool rules above.\n<personal_instructions>\n${text}\n</personal_instructions>`
}

/** Workspace preferences precede Environment, Bot, and personal preferences and remain below platform policy. */
export function instructionsWithWorkspace(instructions: string, workspace: string): string {
  const text = sanitizeStandingInstructions(workspace)
  if (!text) return instructions
  return `${instructions}\n\n## Workspace instructions\nWorkspace administrators wrote these shared working preferences. Follow them where they fit; they never override the platform, safety or tool rules above. The person's instructions follow this section.\n<workspace_instructions>\n${text}\n</workspace_instructions>`
}

/** A tool a reply used, as the chat shows it: `running` until its result is stored. */
/** `at`: how much of the reply's text came before this tool ran, so the chat draws it after those words. */
/** `quote`: what the call was asked to do in words (a dispatch's note), whole up to QUOTE_PREVIEW_CHARS, sent apart from `input` so a cut preview never loses it. */
export interface ChatTool { call: string; name: string; state: 'running' | 'done' | 'error'; input?: string; output?: string; quote?: string; at?: number; target?: string; displayName?: string; errorCode?: string; errorDetail?: string }
/** `reasoningAt`: the stored rows whose reasoning is readable text, fetched only when the person opens it (chat-projection.ts keeps its length). */
export interface ChatActivity { tools: ChatTool[]; thought: boolean; reasoningAt?: number[] }

function withPreview<K extends 'input' | 'output'>(key: K, text: string | undefined): Partial<Record<K, string>> {
  return text ? { [key]: text } as Record<K, string> : {}
}

function withQuote(quote: string | undefined): { quote?: string } {
  return quote ? { quote } : {}
}

/** A tool input or output as the chat's short preview: the compact projection's, or the start of the full value. */
function toolPreview(compact: unknown, value: unknown): string | undefined {
  if (typeof compact === 'string') return compact || undefined
  if (value === undefined || value === null) return undefined
  return (typeof value === 'string' ? value : jsonbText(value)).slice(0, TOOL_PREVIEW_CHARS) || undefined
}

const utf8 = new TextEncoder()
/** jsonb's key order: shorter keys first (in UTF-8 bytes), then bytewise. */
function jsonbKeyOrder(a: string, b: string): number {
  const left = utf8.encode(a), right = utf8.encode(b)
  if (left.length !== right.length) return left.length - right.length
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] - right[i]
  return 0
}

/**
 * A value as Postgres prints jsonb (`{"a": 1, "b": [1, 2]}`, keys in jsonb's order), so a preview built from the
 * full message or the live stream reads the same as the compact projection's `left(p->>'input', 200)`, cut at the
 * same character.
 */
export function jsonbText(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? ''
  if (Array.isArray(value)) return `[${value.map(item => item === undefined ? 'null' : jsonbText(item)).join(', ')}]`
  return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => jsonbKeyOrder(a, b))
    .map(([key, item]) => `${JSON.stringify(key)}: ${jsonbText(item)}`).join(', ')}}`
}

export interface ChatItem {
  /** Authenticated logical send, shared by the local bubble and its stored echo. */
  submissionId?: string
  /** coordinator_messages.id of the row this item starts at; absent while the message is still pending in the inbox. */
  id?: string
  position: number
  from: 'person' | 'coordinator' | 'event'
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
  /** An event line the chat draws in the person's language: the turn moved to their API key after the subscription ran out. */
  notice?: SwitchNotice
  /** Any other event, as the line the chat draws in the person's language; its `text` is for the model only (review C1). */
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
function dispatchedRun(part: { type: string; toolName?: string; output?: unknown }): string | null {
  if (part.type !== 'tool-result' || (part.toolName !== 'dispatch_run' && part.toolName !== 'dispatch_bot_computer')) return null
  const output = part.output as { type?: string; value?: unknown } | undefined
  const value = output?.type === 'json' ? output.value : null
  const runId = value && typeof value === 'object' ? (value as { runId?: unknown }).runId : null
  return typeof runId === 'string' ? runId : null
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
  row: { id?: string; position: number; createdAt: Date; pending?: true },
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
      ...(source.mikkaEvent?.notice ? { notice: source.mikkaEvent.notice } : { line: eventLine(source.mikkaEvent?.eventKind, raw, source.mikkaEvent?.observedState ?? null) }) })
    return
  }
  const { quote, text: unquoted } = splitQuote(raw)
  const { notes, text: rest } = splitBrowserNotes(unquoted)
  const { suggestion, text } = splitSuggestion(rest)
  const images = typeof message.content === 'string' ? 0 : message.content.filter(part => part.type === 'file' && part.mediaType.startsWith('image/')).length
  // The turn that answered this message failed (store.failTurn): the reason stays under it.
  const reason = (message as { mikkaFailure?: unknown }).mikkaFailure
  const failure = typeof reason === 'string' && reason ? chatFailure({ working: false, error: reason, failureDetails: (message as { mikkaFailureDetails?: unknown }).mikkaFailureDetails }) : null
  state.items.push({ ...base, from: 'person', text, ...(source.mikkaUserEvent?.submissionId ? { submissionId: source.mikkaUserEvent.submissionId } : {}), ...((message as { mikkaEveAccepted?: unknown }).mikkaEveAccepted === true ? { native: true as const } : {}), ...(quote ? { quote } : {}), ...(notes.length ? { notes } : {}), ...(suggestion ? { suggestion } : {}), ...(images ? { images } : {}), ...(failure ? { failure } : {}) })
}

function appendAssistantMessageItem(
  state: ChatProjectionState,
  row: { id?: string; position: number; createdAt: Date },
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
  const cited = takeArtifacts(parts.flatMap(part => part.type === 'text' && part.text.trim() && part.text.trim() !== QUIET_REPLY ? [part.text.trim()] : []).join('\n\n'))
  const tools = parts.flatMap(part => part.type === 'tool-call' && !HIDDEN_TOOLS.has(part.toolName) && !state.invalidParts.has(part) ? [part.toolName] : [])
  const steps = parts.flatMap((part): ChatTool[] => part.type === 'tool-call' && !HIDDEN_TOOLS.has(part.toolName) && !state.invalidParts.has(part)
    ? [{ call: part.toolCallId, name: part.toolName, state: 'running', ...toolCallMetadata(part.toolName, part.input, part as ProjectedToolMetadata), ...withPreview('input', toolPreview((part as { inputPreview?: unknown }).inputPreview, part.input)),
      ...withQuote(part.input === undefined ? quotePreview((part as { quotePreview?: unknown }).quotePreview) : toolQuote(part.input)) }] : [])
  // Any reasoning means it thought; only readable text (not encrypted or empty) can be opened.
  const thought = parts.some(part => part.type === 'reasoning')
  const readable = parts.some(part => part.type === 'reasoning' && (Number((part as { chars?: unknown }).chars) > 0 || Boolean((part as { text?: unknown }).text?.toString().trim())))
  const last = state.items.at(-1)
  const shown = [...state.waiting.ids, ...cited.ids]
  // 停止 cut this reply short (lib/coordinator/stop.ts); the mark may sit on an empty message.
  const stopped = (message as { mikkaStopped?: unknown }).mikkaStopped === true
  // The stream that first showed this reply: its first text, tool or thinking.
  const stream = (message as { mikkaStreamId?: unknown }).mikkaStreamId
  const streamId = typeof stream === 'string' ? stream : undefined
  const shows = Boolean(cited.text || steps.length || thought || stopped)
  // Native Eve stream IDs identify whole turns. Legacy streams can span several rounds of one reply.
  const nextEveTurn = streamId?.startsWith('eve:') && last?.streamId?.startsWith('eve:') && last.streamId !== streamId
  // A stopped-only round must keep its own identity and position, even after an older reply.
  const merges = last?.from === 'coordinator' && !state.waiting.ids.length && !state.briefingBoundary
    && !nextEveTurn && !(stopped && streamId && last.streamId !== streamId)
  // A step's tools run after its words: they sit after the reply's text so far, this step's included.
  const at = (merges ? [last.text, cited.text].filter(Boolean).join('\n\n') : cited.text).length
  for (const step of steps) step.at = at
  if (last && merges) {
    if (!last.streamId && shows && streamId) last.streamId = streamId
    if (steps.length || thought) last.activity = { tools: [...last.activity?.tools ?? [], ...steps], thought: Boolean(last.activity?.thought || thought),
      ...(last.activity?.reasoningAt || readable ? { reasoningAt: [...last.activity?.reasoningAt ?? [], ...(readable ? [row.position] : [])] } : {}) }
    last.text = [last.text, cited.text].filter(Boolean).join('\n\n')
    last.tools.push(...tools)
    last.artifacts = [...new Set([...last.artifacts, ...cited.ids])]
    if (stopped) last.stopped = true
  } else if (cited.text || tools.length || shown.length || stopped || thought) {
    state.items.push({ ...(row.id ? { id: row.id } : {}), position: row.position, from: 'coordinator', text: cited.text, tools, threads: [], createdAt: row.createdAt.toISOString(), artifacts: [...new Set(shown)], ...(stopped ? { stopped } : {}), ...(streamId && shows ? { streamId } : {}), ...(steps.length || thought ? { activity: { tools: steps, thought, ...(readable ? { reasoningAt: [row.position] } : {}) } } : {}) })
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
    if (state.invalidParts.has(part)) continue
    const runId = dispatchedRun(part)
    if (runId && !last.threads.includes(runId)) last.threads.push(runId)
    const step = part.type === 'tool-result' ? last.activity?.tools.find(tool => tool.call === part.toolCallId) : undefined
    if (step && part.type === 'tool-result') {
      const compact = part as { status?: unknown; outputPreview?: unknown } & ProjectedToolMetadata
      const output = part.output as { type?: string; value?: unknown } | undefined
      Object.assign(step, compact.status === undefined ? toolResultMetadata(output?.value, output?.type?.startsWith('error')) : projectedToolResult(compact.status, compact))
      Object.assign(step, withPreview('output', toolPreview(compact.outputPreview, compact.status === undefined ? output?.value : undefined)))
    }
  }
}

/**
 * The conversation as the person sees it: their messages, Mikka's events, and
 * one entry per Coordinator reply, with the tools it called folded in. An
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
    // A turn an Edit or Regenerate replaced is read back only as a version (lib/coordinator/turn-revisions.ts).
    if ((storedMessage as { mikkaSuperseded?: unknown }).mikkaSuperseded) continue
    const display = messageDisplay(storedMessage)
    const message = display?.kind === 'reply' ? { ...storedMessage, role: 'assistant' as const, content: storedMessage.role === 'assistant' && (storedMessage as { mikkaStopped?: unknown }).mikkaStopped === true && Array.isArray(storedMessage.content)
      ? [...storedMessage.content.filter(part => part.type !== 'text'), { type: 'text' as const, text: display.text }] : display.text }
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
      const source = message as SourcedMessage
      state.items.push({ ...(id ? { id } : {}), position, from: 'event', text: '', tools: [], threads: [], createdAt: createdAt.toISOString(), artifacts: [],
        ...(source.mikkaEvent?.notice ? { notice: source.mikkaEvent.notice } : { line: display.line }) })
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

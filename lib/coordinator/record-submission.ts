import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { normalizeUserImages, userImageInputsSchema, type UserImageInput } from './user-attachments'
import { coordinatorEvents } from '../db/schema'
import type { db } from '../db'
import type { ArtifactQuote } from '../artifacts/quote'
import type { SuggestionCard } from '../suggestions/card'
import type { BrowserNote } from '../browser/note'
import { MESSAGE_MAX } from '../message-limits'
import { taskDestinationSchema, type TaskDestination } from '../task-destination'
import { dispatchTaskIntent, type DispatchTaskIntent } from '../task-create-command'
import { taskTitleInputSchema } from '../task-title-input'
import { taskRunSettingsSchema, type TaskRunSettings } from '../task-run-settings-schema'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { agentProfileReferenceSchema } from '../factory/agent-profile-reference'
import { factoryExecutionEnvelopeSchema, type FactoryExecutionEnvelope } from '../factory/execution-envelope'

/** Personal Coordinator HTTP contract. Question/approval fields are not supported. */
export const personalSubmissionInput = z.object({
  text: z.string().max(MESSAGE_MAX).default(''),
  images: userImageInputsSchema.optional(),
  submissionId: z.uuid().transform(value => value.toLowerCase()).optional(),
}).strict().refine(value => Boolean(value.text.trim() || value.images?.length), {message:'messageRequired'})

export class SubmissionConflictError extends Error {
  constructor() { super('submissionConflict') }
}

type Executor = Pick<typeof db, 'insert' | 'select'>

function submissionKey(userId: string, botId: string | null, submissionId: string) {
  return `personal_submission:v1:${createHash('sha256').update(JSON.stringify([userId, botId, submissionId])).digest('hex')}`
}

/** Read an existing receipt without inserting an event for an already-dismissed suggestion. */
export async function personalSubmissionRecorded(executor: Pick<typeof db, 'select'>, userId: string, message: { text: string; suggestion: SuggestionCard }, submissionId: string, botId: string): Promise<boolean> {
  const id = personalSubmissionInput.shape.submissionId.parse(submissionId)!
  const [prior] = await executor.select({ userId: coordinatorEvents.userId, botId: coordinatorEvents.botId, kind: coordinatorEvents.kind, issueId: coordinatorEvents.issueId, runId: coordinatorEvents.runId, payload: coordinatorEvents.payload })
    .from(coordinatorEvents).where(eq(coordinatorEvents.dedupeKey, submissionKey(userId, botId, id))).limit(1)
  if (!prior) return false
  if (prior.userId !== userId || prior.botId !== botId || prior.kind !== 'user_message' || prior.issueId !== null || prior.runId !== null || !isDeepStrictEqual(withoutHostSession(prior.payload, id), message)) throw new SubmissionConflictError()
  return true
}

/**
 * Caller authenticates the person, validates the bot's ownership and names
 * the chat's bot: the one the person wrote to, their Coordinator's bot row
 * included (resolved where the message enters), or a suggestion's stored one
 * (null only on a suggestion from before it stored one).
 */
export type PersonalSubmissionOptions = {
  submissionId?: string
  /** An explicit null keeps a no-model admission from acquiring a payer later. */
  expectedModelId?: string | null
  expectedQuestionId?: string | null
  botId: string | null
  images?: readonly UserImageInput[]
  suggestion?: SuggestionCard
  quote?: ArtifactQuote
  notes?: BrowserNote[]
  taskDestination?: TaskDestination
  threadRunSettings?: TaskRunSettings
  profileId?: string
  taskTitle?: string
  taskCommand?: DispatchTaskIntent
  mentions?: import('@mikka/protocol/slash-commands').StructuredMention[]
  humanSessionId?: string
  filesValidated?: true
  turnPolicy?: 'queue' | 'steer'
  planMode?: true
  eveSessionId?: string
  retryOf?: number
  taskRequestSourceEventId?: string
  factoryExecution?: FactoryExecutionEnvelope
  schedule?: {
    scheduleId: string
    occurrenceId: string
    evidence: string
    event?: true
    webhook?: true
    linear?: true
    slack?: true
    composio?: true
    codeReview?: true
  }
}
type AttachmentValidator = (botId: string, ids: readonly string[]) => Promise<void>

export async function recordPersonalSubmission(executor: Executor, userId: string, text: string,
  options: PersonalSubmissionOptions, validateAttachments: AttachmentValidator) {
  const submissionId = personalSubmissionInput.shape.submissionId.parse(options.submissionId)
  const botId = options.botId
  if (!options.filesValidated) {
    const fileIds = splitChatFiles(text).files.map(file => file.id)
    if (fileIds.length) {
      if (!botId) throw new Error('attachmentChatRequired')
      await validateAttachments(botId, fileIds)
    }
  }
  const images = normalizeUserImages(options.images)
  const taskDestination = options.taskDestination ? taskDestinationSchema.parse(options.taskDestination) : undefined
  const threadRunSettings = options.threadRunSettings ? taskRunSettingsSchema.parse(options.threadRunSettings) : undefined
  const profileId = agentProfileReferenceSchema.optional().parse(options.profileId)
  const taskCommand = dispatchTaskIntent.optional().parse(options.taskCommand)
  if (taskCommand && !submissionId) throw new SubmissionConflictError()
  const taskTitle = taskTitleInputSchema.optional().parse(options.taskTitle)
  const mentions = options.mentions?.length ? (await import('@mikka/protocol/slash-commands')).structuredMentionsSchema.parse(options.mentions) : undefined
  const retryOf = z.number().int().positive().optional().parse(options.retryOf)
  const taskRequestSourceEventId=z.uuid().optional().parse(options.taskRequestSourceEventId)
  const factoryExecution = factoryExecutionEnvelopeSchema.optional().parse(options.factoryExecution)
  // An automation's run: the person's own request, sent by their schedule.
  const schedule=z.object({ scheduleId: z.uuid(), occurrenceId: z.uuid(), evidence: z.string().min(1), event: z.literal(true).optional(), webhook: z.literal(true).optional(), linear: z.literal(true).optional(), slack: z.literal(true).optional(), composio: z.literal(true).optional(), codeReview: z.literal(true).optional() }).strict().optional().parse(options.schedule)
  const dedupeKey = submissionId
    ? submissionKey(userId, botId, submissionId)
    : `user_message:${randomUUID()}`
  const event = { userId, botId, kind: 'user_message' as const, dedupeKey, issueId: null, runId: null, payload: { text, source: 'person', ...(options.expectedQuestionId ? { expectedQuestionId: options.expectedQuestionId } : {}), ...(options.expectedModelId !== undefined ? { expectedModelId: options.expectedModelId } : {}), ...(options.turnPolicy === 'steer' ? { turnPolicy: 'steer' } : {}), ...(options.planMode ? { planMode: true } : {}), ...(options.eveSessionId ? { eveSessionId: options.eveSessionId } : {}), ...(submissionId ? { submissionId } : {}), ...(taskCommand ? { taskCommand, taskCreationRequestId: submissionId } : {}), ...(images.length ? { images } : {}),
    ...(options.suggestion ? { suggestion: options.suggestion } : {}),
    ...(options.quote ? { quote: options.quote } : {}), ...(options.notes?.length ? { notes: options.notes } : {}),
    ...(taskDestination ? { taskDestination } : {}), ...(threadRunSettings ? { threadRunSettings } : {}), ...(profileId ? { profileId } : {}), ...(taskTitle ? { taskTitle } : {}), ...(mentions?.length ? { mentions } : {}), ...(retryOf?{retryOf}:{}),...(taskRequestSourceEventId?{taskRequestSourceEventId}:{}),...(factoryExecution?{factoryExecution}:{}),...(schedule?{schedule}:{}),...(options.humanSessionId ? { humanSessionId: options.humanSessionId } : {}) } }
  const [inserted] = await executor.insert(coordinatorEvents).values({ id: randomUUID(), ...event })
    .onConflictDoNothing({ target: coordinatorEvents.dedupeKey }).returning({ id: coordinatorEvents.id })
  if (inserted) return { duplicate: false, eventId: inserted.id }
  // The unique index arbitrates concurrent writers. A separate read observes
  // the winning committed row without changing its payload or delivery state.
  const [prior] = await executor.select({ id: coordinatorEvents.id, userId: coordinatorEvents.userId, botId: coordinatorEvents.botId, kind: coordinatorEvents.kind, issueId: coordinatorEvents.issueId, runId: coordinatorEvents.runId, payload: coordinatorEvents.payload })
    .from(coordinatorEvents).where(eq(coordinatorEvents.dedupeKey, dedupeKey)).limit(1)
  if (!prior) throw new Error('personalSubmissionUnavailable')
  if (!submissionId || prior.userId !== userId || prior.botId !== botId || prior.kind !== event.kind || (prior.issueId !== null && !taskDestination && !taskCommand) || prior.runId !== null || !isDeepStrictEqual(withoutHostSession(prior.payload, submissionId), withoutHostSession(event.payload, submissionId))) throw new SubmissionConflictError()
  return { duplicate: true, eventId: prior.id }
}

/** A replay checks its full body in recordPersonalSubmission, using the
 * originally admitted payer when no option was supplied by the sender. */
export async function personalSubmissionReceipt(executor: Pick<typeof db, 'select'>, userId: string, botId: string, submissionId: string) {
  const [receipt] = await executor.select({
    expectedModelId: sql<string | null>`${coordinatorEvents.payload}->>'expectedModelId'`,
  }).from(coordinatorEvents).where(and(
    eq(coordinatorEvents.dedupeKey, submissionKey(userId, botId, submissionId)),
    eq(coordinatorEvents.userId, userId), eq(coordinatorEvents.botId, botId), eq(coordinatorEvents.kind, 'user_message'),
  )).limit(1)
  return receipt
}

// Replays keep the first immutable provenance. A later session cannot upgrade
// a prior API message to browser authorization or rewrite its original receipt.
// A host-only audience label added after that receipt is not part of its body.
function withoutHostSession(payload: Record<string, unknown>, requestId?: string) {
  const { humanSessionId: _hostSession, planDeliveryId: _planDelivery, source, submissionId, ...content } = payload
  // Older rows omit the echoed operation key. A different one remains a conflict.
  if (submissionId !== undefined && submissionId !== requestId) content.submissionId = submissionId
  if(source!==undefined && source!=='person')return {...content,source}
  return content
}

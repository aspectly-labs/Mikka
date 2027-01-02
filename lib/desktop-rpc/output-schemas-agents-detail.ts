import { z } from 'zod'
import { runFailureSchema } from '@mikka/protocol/run-failure'
import { nativeQuestion } from '@mikka/protocol/device'
import { systemEventDataSchema } from '@mikka/protocol/slash-commands'
import { FACTORY_STAGES } from '@/lib/factory/contract'
import { PROFILE_COLORS, PROFILE_GLYPHS } from '@/lib/factory/agent-profile-mark'
import { MODEL_ROUTING_EFFORTS } from '@/lib/model-routing'
import { threadHistoryPosition } from '@/lib/thread-history'
import {
  compactRunFailureOutput,
  count,
  isoDateTimeOffset,
  object,
  threadFactoryFlowOutput,
  uuid,
} from './output-schemas-primitives'
import { availableCommandOutput, threadContextUsageOutput } from './output-schemas-thread'

const pauseReason = z.enum(['human_control', 'quota_exhausted']).nullable()
const threadRelation = z.enum(['fork', 'side', 'subagent']).nullable()

const threadProfileOutput = object({
  id: z.string().min(1),
  name: z.string(),
  icon: z.enum(PROFILE_GLYPHS),
  color: z.enum(PROFILE_COLORS),
})

const issueThreadDetailMetaOutput = object({
  name: z.string(),
  agentName: z.string(),
  harness: z.string(),
  agentId: uuid.optional(),
  observedModel: z.string().nullable().optional(),
  summary: z.string().nullable(),
  summarySource: z.enum(['report', 'error']).nullable().optional(),
  bot: object({ color: z.string(), shape: z.string() }).nullable().optional(),
  botId: uuid.nullable().optional(),
  profile: threadProfileOutput.nullable().optional(),
})

const issueThreadAttemptOutput = object({
  modelLabel: z.string().optional(),
  pauseReason: pauseReason.optional(),
  stage: z.enum(FACTORY_STAGES).nullable().optional(),
  failureDetails: compactRunFailureOutput.nullable().optional(),
  runId: uuid,
  attempt: z.number().int().positive(),
  status: z.string(),
  outcome: z.string().nullable().optional(),
  stopping: z.boolean(),
  createdAt: z.date(),
  finishedAt: z.date().nullable(),
})

const issueThreadOutput = object({
  threadId: uuid.optional(),
  pauseReason: pauseReason.optional(),
  failureDetails: compactRunFailureOutput.nullable().optional(),
  id: uuid,
  status: z.string(),
  outcome: z.string().nullable().optional(),
  stopping: z.boolean(),
  kind: z.string().optional(),
  threadRelation: threadRelation.optional(),
  tags: z.array(z.string()).optional(),
  folder: z.string().nullable().optional(),
  createdAt: z.date(),
  startedAt: z.date().nullable().optional(),
  finishedAt: z.date().nullable(),
  ownedByCurrentUser: z.boolean(),
  ownerName: z.string().nullable(),
  detail: issueThreadDetailMetaOutput.nullable(),
  rootRunId: uuid,
  latestRunId: uuid,
  attempts: z.array(issueThreadAttemptOutput),
  question: z.enum(['waiting', 'resuming']).nullable(),
  questionWake: object({ generation: z.string(), error: z.string() }).nullable().optional(),
  continuation: object({
    id: uuid,
    status: z.string(),
    pauseReason: pauseReason.optional(),
    outcome: z.string().nullable().optional(),
    stopping: z.boolean(),
  }).nullable(),
})

export const pollIssueThreadsOutput = object({
  threads: z.array(issueThreadOutput),
  live: object({ workspaceId: uuid.nullable() }),
  work: z.null(),
})

const turnDeliveryOutput = z.union([
  object({ turnRunId: uuid, fileCount: count, files: z.array(z.string()), state: z.literal('ready'), additions: count, deletions: count }),
  object({ turnRunId: uuid, fileCount: count, files: z.array(z.string()), state: z.enum(['reported', 'tooLarge']) }),
])

const turnDocumentOutput = object({
  id: uuid,
  title: z.string(),
  version: z.number().int().positive(),
})

const historyChunkOutput = object({
  chunk: z.record(z.string(), z.unknown()),
  at: z.date(),
  copied: z.literal(true).optional(),
  delivery: turnDeliveryOutput.optional(),
  documents: z.array(turnDocumentOutput).optional(),
})

const threadMessageOutput = object({
  id: uuid,
  sourceRunId: uuid.nullable().optional(),
  editable: z.boolean().optional(),
  submissionId: z.string().optional(),
  systemEvent: systemEventDataSchema.optional(),
  text: z.string(),
  at: z.date(),
  author: z.string(),
  image: z.string().nullable(),
  mine: z.boolean(),
  answer: object({ id: uuid, question: z.string() }).optional(),
})

const foremanTurnOutput = object({
  id: uuid,
  message: z.string(),
  response: z.string().nullable(),
  modelLabel: z.string().optional(),
  childThreadId: uuid.optional(),
  outcome: z.enum(['answer', 'question', 'execution', 'failed', 'cancelled']).nullable(),
  at: isoDateTimeOffset,
  finishedAt: isoDateTimeOffset.nullable(),
})

export const getOlderIssueThreadOutput = z.union([
  object({
    chain: z.string(),
    before: threadHistoryPosition.nullable(),
    chunks: z.array(historyChunkOutput),
    messages: z.array(threadMessageOutput),
  }),
  object({
    threadId: uuid,
    turns: z.array(foremanTurnOutput),
    before: uuid.nullable(),
  }),
])

const threadReadReceiptOutput = object({
  id: uuid,
  through: isoDateTimeOffset.nullable(),
  revision: count,
  unread: z.boolean(),
})

const threadDeliveryViewOutput = object({
  modes: z.array(z.enum(['queue', 'steer'])),
  queued: z.array(object({
    id: uuid,
    text: z.string(),
    status: z.enum(['queued', 'delivering', 'sent', 'cancelled', 'failed']),
    failureCode: z.string().nullable(),
    requestId: uuid,
    canSendNow: z.boolean().optional(),
    moveUpToken: uuid.nullable().optional(),
    moveDownToken: uuid.nullable().optional(),
  })),
})

const threadLiveOutput = object({
  viewerId: z.string().min(1).optional(),
  runs: z.array(object({ id: uuid, workspaceId: uuid.nullable() })),
  issueWorkspaceId: uuid.nullable(),
  questionDeadline: object({ at: isoDateTimeOffset, afterMs: z.number().nonnegative() }).nullable(),
  revisions: z.record(z.string(), count).optional(),
})

const threadQuotaViewOutput = object({
  switched: z.array(object({
    runId: uuid,
    subscription: z.enum(['claude', 'codex']),
    plan: z.string().nullable(),
    key: object({ provider: z.string(), name: z.string().nullable(), model: z.string() }),
  })),
  paused: object({
    runId: uuid,
    subscription: z.enum(['claude', 'codex']),
    plan: z.string().nullable(),
    resetsAt: isoDateTimeOffset.nullable(),
    keys: z.array(object({
      keyId: uuid,
      provider: z.string(),
      name: z.string().nullable(),
      last4: z.string(),
      model: z.string(),
    })),
  }).nullable(),
})

const threadChunkCursorOutput = object({
  chain: z.string(),
  runId: uuid.nullable(),
  seq: z.number().int(),
  runs: count,
  count,
})

const threadHistoryPageOutput = object({
  chain: z.string(),
  count,
  before: threadHistoryPosition.nullable(),
  latest: threadHistoryPosition.nullable(),
  append: z.boolean(),
})

const threadPlanItemOutput = object({
  id: z.string().min(1),
  text: z.string().min(1),
  status: z.enum(['pending', 'in_progress', 'completed']),
})

const threadGoalViewOutput = object({
  id: uuid,
  objective: z.string().min(1),
  tokenBudget: z.number().int().min(1).nullable(),
  runId: uuid,
  status: z.enum(['starting', 'active', 'pausing', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete', 'stopped']),
  usage: object({ tokensUsed: count, timeUsedSeconds: count }).nullable(),
})

const runtimeCommandsOutput = object({
  harness: z.enum(['claude_code', 'codex', 'eve', 'mock']),
  commands: z.array(availableCommandOutput).max(500),
  terminalSlashCommands: z.array(z.string().max(160)).max(200).optional(),
})

const foremanChoiceOutput = object({
  id: z.string().min(1).max(1000),
  effort: z.enum(MODEL_ROUTING_EFFORTS).optional(),
  entryId: z.string().min(1).optional(),
})

const foremanStateOutput = object({
  target: z.enum(['worker', 'foreman']),
  turnId: uuid.nullable(),
  turns: z.array(foremanTurnOutput),
  before: uuid.nullable(),
  choice: foremanChoiceOutput.nullable(),
  model: z.string().nullable(),
  effort: z.enum(MODEL_ROUTING_EFFORTS).nullable(),
  repositoryKeys: z.array(z.string().min(1)).optional(),
})

const workerDetailThreadOutput = issueThreadOutput.extend({
  inputRequests: z.array(nativeQuestion).optional(),
  issueId: uuid.nullable(),
  factoryTaskId: uuid.nullable(),
  factoryFlow: threadFactoryFlowOutput.optional(),
  failureDetails: runFailureSchema.nullable(),
  prompt: z.string(),
  hasInstructions: z.literal(true).optional(),
  stopRequestedAt: z.date().nullable(),
  replyAvailable: z.boolean(),
  retryAvailable: z.boolean(),
  feedbackEligible: z.boolean(),
  error: z.string().nullable(),
  quota: threadQuotaViewOutput.nullable(),
})

const foremanOnlyDetailMetaOutput = issueThreadDetailMetaOutput.partial().extend({
  name: z.string().nullable(),
  botId: uuid.nullable().optional(),
})

const foremanOnlyThreadOutput = object({
  id: uuid,
  threadId: uuid,
  issueId: uuid.nullable(),
  factoryTaskId: uuid.nullable(),
  factoryFlow: threadFactoryFlowOutput,
  prompt: z.string(),
  latestRunId: uuid.nullable(),
  attempts: z.array(issueThreadAttemptOutput),
  detail: foremanOnlyDetailMetaOutput,
  ownedByCurrentUser: z.literal(true),
  stopping: z.boolean(),
  status: z.enum(['running', 'failed', 'stopped', 'succeeded']),
  replyAvailable: z.boolean(),
  error: z.string().nullable(),
})

const workerIssueThreadDetailOutput = object({
  readReceipts: z.array(threadReadReceiptOutput).optional(),
  delivery: threadDeliveryViewOutput.optional(),
  live: threadLiveOutput.optional(),
  thread: workerDetailThreadOutput,
  historyPage: threadHistoryPageOutput.optional(),
  messageUpdates: z.array(threadMessageOutput).optional(),
  chunks: z.array(historyChunkOutput),
  messages: z.array(threadMessageOutput),
  chunkCursor: threadChunkCursorOutput.nullable(),
  chunksAppend: z.boolean(),
  promptOmitted: z.literal(true).optional(),
  context: threadContextUsageOutput.optional(),
  composerModel: object({ selected: z.string().nullable(), served: z.string().nullable() }).optional(),
  plan: z.array(threadPlanItemOutput).nullable().optional(),
  goal: threadGoalViewOutput.optional(),
  goalActions: object({ start: z.boolean(), resume: z.boolean(), claude: z.literal(true).optional() }).optional(),
  runtimeCommands: runtimeCommandsOutput.nullable().optional(),
  planAvailable: z.boolean().optional(),
  codexPlanEnabled: z.boolean().optional(),
  foreman: foremanStateOutput.optional(),
})

const foremanOnlyIssueThreadDetailOutput = object({
  readReceipts: z.array(threadReadReceiptOutput).optional(),
  delivery: threadDeliveryViewOutput.optional(),
  live: threadLiveOutput.optional(),
  thread: foremanOnlyThreadOutput,
  historyPage: threadHistoryPageOutput.optional(),
  messageUpdates: z.array(threadMessageOutput).optional(),
  chunks: z.array(historyChunkOutput),
  messages: z.array(threadMessageOutput),
  chunkCursor: threadChunkCursorOutput.nullable(),
  chunksAppend: z.boolean(),
  promptOmitted: z.literal(true).optional(),
  context: threadContextUsageOutput.optional(),
  composerModel: object({ selected: z.string().nullable(), served: z.string().nullable() }).optional(),
  plan: z.array(threadPlanItemOutput).nullable().optional(),
  goal: threadGoalViewOutput.optional(),
  goalActions: object({ start: z.boolean(), resume: z.boolean(), claude: z.literal(true).optional() }).optional(),
  runtimeCommands: runtimeCommandsOutput.nullable().optional(),
  planAvailable: z.boolean().optional(),
  codexPlanEnabled: z.boolean().optional(),
  foreman: foremanStateOutput,
})

export const getIssueThreadOutput = z.union([
  workerIssueThreadDetailOutput,
  foremanOnlyIssueThreadDetailOutput,
])

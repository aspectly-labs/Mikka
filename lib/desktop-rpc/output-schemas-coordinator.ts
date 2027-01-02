import { z } from 'zod'
import { runFailureSchema } from '@mikka/protocol/run-failure'
import { EVE_AVAILABLE_COMMANDS, mikkaHostCommands } from '@mikka/protocol/slash-commands'
import { artifactQuoteSchema } from '@/lib/artifacts/quote'
import { browserNotesSchema } from '@/lib/browser/note'
import { CLOUD_ERROR_STATUS, type CloudErrorCode } from '@/lib/cloud-services/errors'
import { PROFILE_COLORS, PROFILE_GLYPHS } from '@/lib/factory/agent-profile-mark'
import { suggestionCardSchema } from '@/lib/suggestions/card'
import {
  count,
  isoDateTimeOffset,
  listLiveReadOutput,
  object,
  threadFactoryFlowOutput,
  uuid,
} from './output-schemas-primitives'
import { artifactSummary, availableCommandOutput } from './output-schemas-thread'

const cloudErrorCodes = Object.keys(CLOUD_ERROR_STATUS) as [CloudErrorCode, ...CloudErrorCode[]]
const hostedRefusalCode = z.enum([
  'verification_required',
  'free_allowance_used',
  'points_exhausted',
  'platform_paused',
  'usage_in_progress',
  'usage_concurrency_limit',
  'usage_cost_unavailable',
  'usage_budget_exhausted',
  'billing_authorization_revoked',
  'billing_scope_missing',
  'billing_owner_missing',
])
const subscriptionRefusalNotice = z.enum([
  'selectionChanged',
  'unavailable',
  'reconnect',
  'runtimeUnavailable',
  'quotaUsed',
  'quotaChecking',
  'retry',
  'rateLimited',
  'accessDenied',
  'modelRejected',
  'modelNotReported',
  'modelRequired',
])
const modelRouteHealth = z.union([
  object({ reason: z.literal('not_connected'), action: z.literal('connect') }),
  object({ reason: z.literal('signed_out'), action: z.literal('reconnect') }),
  object({ reason: z.literal('key_rejected'), action: z.literal('replace_key') }),
  object({ reason: z.literal('turned_off'), action: z.literal('turn_on') }),
  object({ reason: z.literal('out_of_usage'), resetsAt: z.string().nullable() }),
])
const chatFailureCommon = {
  rejection: z.enum(['not_connected', 'disconnected']).optional(),
  health: modelRouteHealth.optional(),
  raw: z.string().optional(),
  failureDetails: runFailureSchema.optional(),
}
const chatFailureOutput = z.union([
  object({ kind: z.literal('hosted'), code: hostedRefusalCode, ...chatFailureCommon }),
  object({ kind: z.literal('subscription'), notice: subscriptionRefusalNotice, ...chatFailureCommon }),
  object({ kind: z.literal('wake'), code: z.enum(['wake_failed', 'wake_start_unconfirmed', 'wake_exhausted']), ...chatFailureCommon }),
  object({ kind: z.literal('failed'), reason: z.enum(['balance', 'tools', 'modelRequired']).optional(), cloudCode: z.enum(cloudErrorCodes).optional(), ...chatFailureCommon }),
])

const eventLineOutput = object({
  kind: z.enum([
    'runFinished', 'runRetried', 'runSwitched', 'runPaused', 'runWaitingDevice', 'runDeviceBack',
    'issueStatus', 'issueSnapshot', 'issueAssigned', 'issueCommented', 'issueMentioned',
    'runReport', 'runQuestion', 'runBlocked', 'artifact', 'action', 'scheduleRan', 'scheduleDue', 'other',
  ]),
  runId: z.string().nullable(),
  issueId: z.string().nullable(),
  status: z.string().nullable(),
  title: z.string().nullable(),
  message: z.string().optional(),
})

const chatToolOutput = object({
  call: z.string(),
  name: z.string(),
  state: z.enum(['running', 'done', 'error']),
  input: z.string().optional(),
  output: z.string().optional(),
  quote: z.string().optional(),
  at: count.optional(),
  target: z.string().optional(),
  displayName: z.string().optional(),
  errorCode: z.string().optional(),
  errorDetail: z.string().optional(),
})

const chatItemOutput = object({
  submissionId: z.string().optional(),
  id: z.string().optional(),
  attemptId: uuid.optional(),
  position: count,
  from: z.enum(['person', 'coordinator', 'event']),
  modelLabel: z.string().optional(),
  text: z.string(),
  tools: z.array(z.string()),
  threads: z.array(z.string()),
  createdAt: isoDateTimeOffset,
  pending: z.literal(true).optional(),
  native: z.literal(true).optional(),
  quote: artifactQuoteSchema.optional(),
  notes: browserNotesSchema.optional(),
  suggestion: suggestionCardSchema.optional(),
  images: count.optional(),
  artifacts: z.array(z.string()),
  line: eventLineOutput.optional(),
  streamId: z.string().optional(),
  activity: object({
    tools: z.array(chatToolOutput),
    thought: z.boolean(),
    reasoningAt: z.array(count).optional(),
  }).optional(),
  stopped: z.literal(true).optional(),
  failure: chatFailureOutput.optional(),
  welcome: z.literal(true).optional(),
})

const issuePullRequestOutput = object({
  url: z.url().max(500),
  state: z.enum(['open', 'draft', 'merged', 'closed']),
  title: z.string().max(256).optional(),
  additions: count.optional(),
  deletions: count.optional(),
})

const taskReviewChecksOutput = object({
  total: count,
  passed: count,
  failed: count,
  pending: count,
  neutral: count,
  sha: z.string(),
  observedAt: isoDateTimeOffset,
  fingerprint: z.string(),
})

const taskReviewSummaryOutput = object({
  taskId: uuid,
  activeRunId: uuid.optional(),
  reviewRef: object({ snapshotId: uuid, sourceVersion: z.string() }).nullable(),
  pr: object({
    number: z.number().int().positive(),
    url: z.url(),
    state: z.string(),
    observedAt: isoDateTimeOffset,
    headSha: z.string().optional(),
    mergeable: z.boolean().nullable().optional(),
    draft: z.boolean().optional(),
  }).nullable(),
  files: count.nullable(),
  additions: count.nullable(),
  deletions: count.nullable(),
  countsKnown: z.boolean(),
  checks: taskReviewChecksOutput.nullable(),
  mergeTarget: object({
    reviewRef: object({ snapshotId: uuid, sourceVersion: z.string() }),
    binding: z.unknown(),
    expectedHeadSha: z.string().nullable(),
  }).nullable(),
  nativeMergeTarget: object({
    pullRef: object({
      runId: uuid,
      repoId: uuid,
      repositoryId: z.string(),
      number: z.number().int().positive(),
      baseSha: z.string(),
      producerRunId: uuid,
    }),
    binding: z.unknown(),
    expectedHeadSha: z.string(),
  }).nullable(),
  nativeChecksRef: object({
    runId: uuid,
    repoId: uuid,
    repositoryId: z.string(),
    number: z.number().int().positive(),
    baseSha: z.string(),
    headSha: z.string(),
  }).nullable(),
  running: z.boolean(),
  branch: z.string().optional(),
  permissions: object({
    canMerge: z.boolean(),
    canSend: z.boolean(),
    canTerminal: z.boolean(),
    reasons: object({
      merge: z.string().optional(),
      send: z.string().optional(),
      terminal: z.string().optional(),
    }),
  }),
  live: object({ workspaceId: uuid }),
  reclaimed: z.boolean(),
})

const issueLatestRunOutput = object({
  status: z.string(),
  outcome: z.string().nullable(),
  stopReason: z.string().nullable().optional(),
})

const runMachineOutput = z.union([
  object({ kind: z.literal('cloud') }),
  object({ kind: z.literal('device'), name: z.string() }),
])

const citationSourceOutput = z.union([
  object({
    kind: z.literal('issue'),
    id: uuid,
    number: z.number().int().positive().nullable(),
    identifier: z.string().nullable(),
    title: z.string(),
    status: z.string(),
    priority: z.string(),
    run: issueLatestRunOutput.nullable().optional(),
    pullRequests: z.array(issuePullRequestOutput).optional(),
    review: taskReviewSummaryOutput.nullable().optional(),
  }),
  object({
    kind: z.literal('run'),
    id: uuid,
    agentName: z.string(),
    harness: z.string(),
    status: z.string(),
    outcome: z.string().nullable().optional(),
    stopReason: z.string().nullable().optional(),
    group: z.enum(['running', 'blocked', 'waiting', 'idle', 'resolved']).optional(),
    issue: object({
      id: uuid,
      number: z.number().int().positive().nullable(),
      identifier: z.string().nullable(),
      title: z.string(),
      status: z.string().optional(),
      run: issueLatestRunOutput.nullable().optional(),
      review: taskReviewSummaryOutput.nullable().optional(),
    }).nullable(),
    title: z.string().nullable().optional(),
    name: z.string(),
    summary: z.string().nullable(),
    steps: count,
    createdAt: isoDateTimeOffset,
    finishedAt: isoDateTimeOffset.nullable(),
    pullRequests: z.array(issuePullRequestOutput).optional(),
    info: object({
      machine: runMachineOutput.nullable(),
      harness: z.string().nullable(),
      model: z.string().nullable(),
      payer: object({ provider: z.string(), plan: z.string().nullable(), ownerName: z.string().nullable() }).nullable(),
      movedTo: runMachineOutput.nullable(),
    }).optional(),
    subagent: object({
      profile: object({ name: z.string(), icon: z.enum(PROFILE_GLYPHS), color: z.enum(PROFILE_COLORS) }).nullable(),
      model: z.string().nullable(),
      brief: z.string().nullable(),
    }).optional(),
  }),
])

const conversationUsageOutput = object({
  estimated: z.literal(true),
  used: count,
  compactAt: count,
  share: z.number().int().min(0).max(100),
  compactsNextTurn: z.boolean(),
  keepRecent: count,
  hasSummary: z.boolean(),
  windowTokens: z.null(),
})

const chatSourcesMap = z.record(z.string(), citationSourceOutput)
const chatArtifactsMap = z.record(z.string(), artifactSummary)

export const coordinatorHistoryOutput = object({
  version: z.string().optional(),
  homeThreadId: uuid.optional(),
  items: z.array(chatItemOutput),
  streamRunId: z.string().optional(),
  cursor: count.optional(),
  persistedStreamIds: z.array(z.string()).optional(),
  working: z.boolean(),
  error: z.string().nullable(),
  cause: z.string().optional(),
  failureDetails: runFailureSchema.optional(),
  factoryFlow: threadFactoryFlowOutput.optional(),
  expectedQuestionId: uuid.nullable(),
  sources: chatSourcesMap,
  artifacts: chatArtifactsMap,
  continuation: object({ after: count, prefix: z.string(), cursor: count }).optional(),
  historyBefore: count.optional(),
  context: conversationUsageOutput.optional(),
})

const deviceTurnOutput = object({ threadId: uuid, attemptId: uuid })

const coordinatorChatOutput = coordinatorHistoryOutput.extend({
  deviceTurn: deviceTurnOutput.optional(),
  botId: uuid,
  enabled: z.boolean(),
  after: count.optional(),
  baseCursor: count.optional(),
  metadataRefresh: z.boolean().optional(),
  live: listLiveReadOutput.optional(),
})

const unchangedChatOutput = object({
  homeThreadId: uuid.optional(),
  expectedQuestionId: uuid.nullable(),
  deviceTurn: deviceTurnOutput.optional(),
  unchanged: z.literal(true),
  version: z.string(),
  cursor: count,
  streamRunId: z.string().optional(),
  working: z.boolean(),
  error: z.string().nullable(),
  cause: z.string().optional(),
  failureDetails: runFailureSchema.optional(),
  factoryFlow: threadFactoryFlowOutput.optional(),
  botId: uuid,
  enabled: z.boolean(),
  live: listLiveReadOutput.optional(),
  metadata: object({ sources: chatSourcesMap, artifacts: chatArtifactsMap }).optional(),
})

export const pollCoordinatorChatOutput = z.union([coordinatorChatOutput, unchangedChatOutput])

const coordinatorAuthFailure = object({
  error: z.enum(['authRequired', 'botNotFound', 'validationGeneric', 'workspaceAccessDenied', 'generic']),
  params: z.undefined().optional(),
})

export const syncCoordinatorChatOutput = z.union([
  object({ chat: pollCoordinatorChatOutput }),
  coordinatorAuthFailure,
])

export const welcomeCoordinatorOutput = z.union([
  object({ queued: z.boolean(), reason: z.literal('modelRequired').optional() }),
  coordinatorAuthFailure,
])

export const stopCoordinatorTurnOutput = z.union([
  object({ stopped: z.boolean() }),
  coordinatorAuthFailure,
])

export const retryCoordinatorTurnOutput = z.union([
  object({ queued: z.literal(true) }),
  object({ queued: z.literal(false), reason: z.enum(['unavailable', 'working', 'nothingToRetry', 'accountUnavailable']) }),
  coordinatorAuthFailure,
])

export const sendSuggestionOutput = z.union([
  object({ queued: z.literal(true) }),
  object({
    error: z.enum([
      'authRequired',
      'botNotFound',
      'coordinatorUnavailable',
      'messageRequired',
      'submissionConflict',
      'suggestionNotFound',
      'threadCannotContinue',
      'threadReplaced',
      'validationGeneric',
      'workspaceAccessDenied',
    ]),
    params: z.undefined().optional(),
  }),
])

const botHostCommandCount = mikkaHostCommands({ threadSurface: 'bot', canStop: true, hasTask: false, botPlan: true }).length

export const getBotCommandsOutput = object({
  harness: z.literal('eve'),
  commands: z.array(availableCommandOutput).max(100 + botHostCommandCount + EVE_AVAILABLE_COMMANDS.length),
  discovering: z.literal(false),
})

import { z } from 'zod'
import { ARTIFACT_ENGINES, RICH_ARTIFACT_TYPES } from '@mikka/protocol/open-artifact'
import { AVAILABLE_COMMAND_SOURCES, systemEventDataSchema } from '@mikka/protocol/slash-commands'
import { runFailureSchema } from '@mikka/protocol/run-failure'
import { THREAD_HISTORY_PAGE_SIZE, threadHistoryPosition } from '@/lib/thread-history'
import { THREAD_PULL_PAGE_SIZE } from '@/lib/thread-pull-limits'
import { BOT_DEFAULT_AGENTS, BOT_INSTRUCTIONS_MAX, botRunsOnSchema } from '@/lib/bot-settings'
import { CONTEXT_SEGMENT_KEYS, PROMPT_BUDGET_TOKENS } from '@/lib/context-usage'
import { MODEL_ROUTING_EFFORTS } from '@/lib/model-routing'
import { ENVIRONMENT_REPOSITORY_CLONES, ENVIRONMENT_SCOPES } from '@/lib/project-resources/contracts'
import { isReservedEnvName, SECRET_NAME } from '@/lib/secrets/format'
import { taskDestinationSchema } from '@/lib/task-destination'
import { MACHINE_SIZES, machineHourlyUsd, machineSkuGeometry, type MachineSize } from '@/lib/cloud-computer/machine-pricing'
import { E2B_MACHINE_SIZES } from '@/lib/cloud-computer/e2b-template-pricing'
import { cloudTemplateKindSchema } from '@/lib/cloud-template-models'
import { TOOLKIT_SLUG } from '@/lib/composio-accounts'
import { archiveIdleDays, directoryPullSchema } from '@/lib/conversation-directory-input'
import { SEND_KEYS } from '@/lib/send-key'
import { THREAD_TITLE_TRIGGERS, type ThreadTitleTriggers } from '@/lib/thread-title'
import { API_SCOPES, PAT_NAME_MAX } from '@/lib/tokens/format'
import type { DesktopActionName } from './schemas'

const object = z.strictObject
const uuid = z.uuid()
const count = z.number().int().nonnegative()
const isoDateTime = z.iso.datetime()
const actorId = z.string().min(1).max(255)
const dateOnly = z.union([z.literal(''), z.iso.date()])
const environmentRepositoryKeyOutput = z.string()
  .regex(/^v2\/[a-z0-9.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/)
  .refine(value => value.split('/').every(part => part !== '.' && part !== '..'))
const projectBranchOutput = z.string().min(1).max(250)
  .refine(value => ![...value].some(char => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127 || '~^:?*[\\'.includes(char))
    && !value.includes('..') && !value.includes('@{') && !value.endsWith('.') && !value.endsWith('/') && !value.startsWith('-')
    && value.split('/').every(part => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock')))
const environmentRepositoryOutput = object({
  key: environmentRepositoryKeyOutput,
  clone: z.enum(ENVIRONMENT_REPOSITORY_CLONES),
  baseBranch: projectBranchOutput.nullable(),
  primary: z.boolean(),
})

const desktopSession = object({
  user: object({
    id: z.string().min(1).max(200),
    name: z.string().max(320),
    email: z.string().max(320),
    image: z.string().max(2048).nullable(),
    emailVerified: z.boolean(),
  }),
  session: object({ id: z.string().min(1).max(200) }),
})

const desktopBootstrap = desktopSession.extend({
  edition: z.enum(['community', 'cloud']).optional(),
  googleEnabled: z.boolean(),
  githubEnabled: z.boolean(),
  emailEnabled: z.boolean(),
  features: object({ flags: z.record(z.string(), z.boolean()), cloudComputer: z.boolean() }),
  daemonPackageName: z.string().min(1),
  onboarding: z.boolean(),
  computer: z.enum(['none', 'ask']),
  requestedWorkspaceSelected: z.boolean().optional(),
  cacheWorkspace: object({ workspaceId: uuid, role: z.enum(['admin', 'member']) }).nullable(),
  liveHomeWorkspaceId: uuid.nullable(),
})

const dispatchedTaskReceipt = object({
  version: z.literal(1),
  taskId: uuid,
  identifier: z.string().min(1).max(100),
  dispatch: object({ sourceEventId: uuid, botId: uuid }),
})

const createTaskOnlyError = z.enum([
  'accessChangeConfirmationRequired',
  'agentNotFound',
  'issueCreateFailed',
  'issueMetadataInvalid',
  'issueNotFound',
  'issueOutdated',
  'memberNotFound',
  'memberNotJoined',
  'projectMoveFailed',
  'submissionConflict',
  'teamIssueAccessDenied',
  'teamIssueChanged',
  'teamIssueInvalid',
  'teamIssueOutcomeUnknown',
  'teamIssueRequestConflict',
  'teamIssueRetry',
  'validationGeneric',
  'workspaceAccessDenied',
])
const actionFailureOutput = object({
  error: createTaskOnlyError,
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  requestId: uuid.optional(),
  confirmable: z.literal(true).optional(),
})
const createTaskOnlyOutput = z.union([
  object({ version: z.literal(1), taskId: uuid, identifier: z.string().min(1).max(100), dispatch: z.null() }),
  actionFailureOutput,
])

const sendIssueThreadReplyError = z.enum([
  'agentHarnessMissing',
  'agentNoDevice',
  'agentRepoMissing',
  'authRequired',
  'executionAccountUnavailable',
  'issueNotFound',
  'messageRequired',
  'planTaskRequired',
  'referenceBroken',
  'runInvalid',
  'runNotActive',
  'runNotFound',
  'submissionConflict',
  'threadCannotContinue',
  'threadDeliveryUnavailable',
  'threadModelUnavailable',
  'threadPlanChanged',
  'threadRecoveryUnavailable',
  'threadReplaced',
  'threadStopping',
  'threadSubmissionOutcomeUnconfirmed',
  'validationGeneric',
  'workspaceAccessDenied',
])
const sendIssueThreadReplyBlocked = object({
  command: z.string().min(1).max(160),
  originalText: z.string().min(1).max(10_000),
  validCommands: z.array(z.string().min(1).max(160)).max(500),
  reason: z.enum(['dangerous_passthrough', 'terminal_only', 'host_owned']),
})
const sendIssueThreadReplyOutput = z.union([
  object({
    sent: z.literal(true),
    runId: uuid,
    continued: z.boolean(),
  }),
  object({
    sent: z.literal(true),
    runId: uuid,
    continued: z.literal(false),
    blocked: sendIssueThreadReplyBlocked,
  }),
  object({
    error: sendIssueThreadReplyError,
    params: z.undefined().optional(),
  }),
])

const alreadyTrimmed = (value: string) => !/^\s/.test(value) && !/\s$/.test(value)
const availableCommandOutput = object({
  name: z.string().min(1).max(160).refine(alreadyTrimmed),
  description: z.string().max(500),
  input: object({ hint: z.string().max(200) }).optional(),
  _meta: object({
    source: z.enum(AVAILABLE_COMMAND_SOURCES),
    aliases: z.array(z.string().min(1).max(80).refine(alreadyTrimmed)).max(10).optional(),
    server: z.string().min(1).max(120).refine(alreadyTrimmed).optional(),
  }),
})
// Runtime catalogues are bounded at 500 before merge; the fixed coding host
// catalogue can add at most 9 commands in the current producer implementation.
const threadCommandsOutput = object({
  harness: z.enum(['claude_code', 'codex', 'mock']),
  commands: z.array(availableCommandOutput).max(509),
  discovering: z.boolean(),
  terminalSlashCommands: z.array(z.string().max(160)).max(200),
})

const contextSegmentKey = z.enum(CONTEXT_SEGMENT_KEYS)
const contextSegmentOutput = object({
  key: contextSegmentKey,
  tokens: z.number().int().positive(),
})
const contextComposerModelOutput = object({
  selected: z.string().nullable(),
  served: z.string().nullable(),
}).refine(value => value.selected !== null || value.served !== null)
const validContextUsagePartition = (value: {
  used: number
  segments: readonly { key: typeof CONTEXT_SEGMENT_KEYS[number]; tokens: number }[]
  unmeasured: readonly typeof CONTEXT_SEGMENT_KEYS[number][]
}) => {
  const segmentKeys = new Set(value.segments.map(segment => segment.key))
  const unmeasuredKeys = new Set(value.unmeasured)
  if (segmentKeys.size !== value.segments.length || unmeasuredKeys.size !== value.unmeasured.length) return false
  if (segmentKeys.size + unmeasuredKeys.size !== CONTEXT_SEGMENT_KEYS.length) return false
  for (const key of segmentKeys) if (unmeasuredKeys.has(key)) return false
  let total = 0
  for (let i = 0; i < value.segments.length; i++) {
    total += value.segments[i].tokens
    if (i > 0 && value.segments[i - 1].tokens < value.segments[i].tokens) return false
  }
  return total === value.used
}
const threadContextUsageBase = object({
  estimated: z.literal(true),
  used: count,
  segments: z.array(contextSegmentOutput).max(CONTEXT_SEGMENT_KEYS.length),
  unmeasured: z.array(contextSegmentKey).max(CONTEXT_SEGMENT_KEYS.length),
  promptUsed: count,
  promptBudget: z.literal(PROMPT_BUDGET_TOKENS),
  model: z.string().nullable(),
  composerModel: contextComposerModelOutput.optional(),
  compactAtTokens: z.null(),
  windowTokens: z.null(),
})
const threadContextUsageOutput = threadContextUsageBase.refine(validContextUsagePartition)
const threadContextStatsOutput = object({
  usage: threadContextUsageOutput,
})

const conversationKind = z.enum(['run', 'chat'])
const conversationOutput = object({
  id: uuid, kind: conversationKind, threadId: uuid.optional(), issueId: uuid.nullable(), botId: uuid.nullish(),
  title: z.string(), identifier: z.string().nullable(), taskTitle: z.string().nullable(),
  linkedTasks: z.array(object({ id: uuid, identifier: z.string().nullable(), title: z.string() })).optional(),
  pulls: z.array(directoryPullSchema.strict()), state: z.enum(['working', 'waiting', 'idle', 'failed']),
  at: isoDateTime, pinned: z.boolean(), unread: z.boolean().optional(), folder: z.string().nullish(),
  tags: z.array(z.string()).optional(),
})
const conversationPage = object({
  items: z.array(conversationOutput).max(100),
  cursor: object({ pinned: z.boolean(), at: isoDateTime, id: uuid, kind: conversationKind.optional() }).nullable(),
})
const referenceOutput = object({
  kind: z.enum(['thread', 'task', 'pr', 'device', 'bot', 'plugin', 'subagent']),
  id: z.string().min(1), title: z.string(), detail: z.string().optional(), conversationKind: z.literal('chat').optional(),
})
const pullIdentity = object({ repo: z.string().min(1), number: count.positive() })
const pullOutput = pullIdentity.extend({
  runId: uuid, issueId: uuid, url: z.string().min(1), title: z.string().nullable(),
  state: z.enum(['open', 'draft', 'merged', 'closed']), headSha: z.string().nullable(),
  autoMerge: z.boolean(), mergeIntentState: z.enum(['armed', 'cancelled', 'merged', 'failed']).nullable(),
})
const pullOutcome = pullIdentity.extend({
  outcome: z.enum(['armed', 'refused', 'merged', 'failed']), code: z.string().nullable(),
})
const pullIntentOutput = object({
  state: z.enum(['armed', 'cancelled']).nullable(), outcome: pullOutcome.nullable(),
}).nullable()

const systemEvent = z.union(systemEventDataSchema.options.map(option => option.strict()))
const messageOutput = object({
  id: uuid, sourceRunId: uuid.nullish(), editable: z.boolean().optional(), submissionId: uuid.optional(),
  text: z.string(), author: z.string(), image: z.string().nullable(), mine: z.boolean(), at: z.date(),
  answer: object({ id: uuid, question: z.string() }).optional(), systemEvent: systemEvent.optional(),
})
// Agent chunk payloads are provider-defined JSON. The envelope belongs to Mikka.
const chunkOutput = object({ at: z.date(), chunk: z.record(z.string(), z.json()) })
const pageBoundary = { chain: z.string(), before: threadHistoryPosition.nullable() }
const withinPage = (page: { chunks: unknown[]; messages: unknown[] }) =>
  page.chunks.length + page.messages.length <= THREAD_HISTORY_PAGE_SIZE
const olderThreadOutput = object({
  ...pageBoundary, chunks: z.array(chunkOutput).max(THREAD_HISTORY_PAGE_SIZE),
  messages: z.array(messageOutput).max(THREAD_HISTORY_PAGE_SIZE),
}).refine(withinPage)

const turnStatus = object({
  status: z.string(), stopping: z.boolean(), outcome: z.string().nullish(),
  pauseReason: z.enum(['human_control', 'quota_exhausted']).nullish(),
})
const turnOutput = turnStatus.extend({ createdAt: z.date(), finishedAt: z.date().nullable() })
const compactFailure = object(runFailureSchema.shape).omit({ causes: true, providerMessage: true })
const attemptOutput = turnOutput.extend({
  runId: uuid, attempt: count.positive(), failureDetails: compactFailure.nullish(),
  stage: z.enum(['review', 'clarify', 'spec', 'execute', 'verify', 'approval', 'publish', 'monitor']).nullish(),
})
const executionDetail = object({
  name: z.string(), agentName: z.string(), harness: z.string(), agentId: uuid.optional(),
  observedModel: z.string().nullish(), summary: z.string().nullable(), summarySource: z.enum(['error', 'report']).nullish(),
  bot: object({ color: z.string(), shape: z.string() }).nullish(), botId: uuid.nullish(),
  profile: object({
    id: z.string(), name: z.string(), icon: z.enum(['check', 'square', 'chevrons', 'lens', 'lines', 'stairs', 'diamond', 'arrow']),
    color: z.enum(['blue', 'teal', 'emerald', 'violet', 'pink']),
  }).nullish(),
})
const quotaTurn = object({ runId: uuid, subscription: z.enum(['codex', 'claude']), plan: z.string().nullable() })
const quotaOutput = object({
  switched: z.array(quotaTurn.extend({ key: object({ provider: z.string(), name: z.string().nullable(), model: z.string() }) })),
  paused: quotaTurn.extend({ resetsAt: z.string().nullable(), keyReady: z.boolean() }).nullable(),
})
const modelSource = object({
  harness: z.enum(['codex', 'claude_code']), model: z.string(), source: z.enum(['subscription', 'api_key', 'credits']),
})
const fallbackBase = object({
  runId: uuid, from: modelSource, failure: z.enum(['model', 'unavailable', 'balance', 'auth']),
  reasons: z.array(object({ choice: modelSource, reason: z.string() })).optional(),
  card: object({
    title: z.string(), description: z.string(),
    options: z.array(object({ value: z.string(), label: z.string(), action: z.enum(['modelSettings', 'e2bKey', 'connectServer']) })),
  }).optional(),
})
const fallbackOutput = z.union([
  fallbackBase.extend({ state: z.literal('switched'), to: modelSource, continuationRunId: uuid }),
  fallbackBase.extend({ state: z.enum(['blocked', 'picked']) }),
])
const issueThreadOutput = turnOutput.extend({
  id: uuid, threadId: uuid.optional(), kind: z.string().optional(), startedAt: z.date().nullish(),
  threadRelation: z.enum(['fork', 'side', 'subagent']).nullish(), tags: z.array(z.string()).optional(), folder: z.string().nullish(),
  ownedByCurrentUser: z.boolean(), ownerName: z.string().nullable(), detail: executionDetail.nullable(),
  rootRunId: uuid, latestRunId: uuid, attempts: z.array(attemptOutput),
  question: z.enum(['waiting', 'resuming']).nullable(), questionWake: object({ generation: uuid, error: z.string() }).nullish(),
  continuation: turnStatus.extend({ id: uuid }).nullable(), failureDetails: runFailureSchema.nullable(),
  prompt: z.string(), hasInstructions: z.literal(true).optional(), stopRequestedAt: z.date().nullable(),
  replyAvailable: z.boolean(), retryAvailable: z.boolean(), feedbackEligible: z.boolean(), error: z.string().nullable(),
  quota: quotaOutput.nullable(), modelFallback: z.array(fallbackOutput).nullish(), modelFallbackPending: z.boolean().optional(),
})
const threadDetailOutput = object({
  thread: issueThreadOutput,
  readReceipts: z.array(object({ id: uuid, through: isoDateTime.nullable(), revision: count, unread: z.boolean() })).optional(),
  delivery: object({
    modes: z.array(z.enum(['queue', 'steer', 'interrupt'])).max(3),
    queued: z.array(object({
      id: uuid, text: z.string(), status: z.enum(['failed', 'cancelled', 'queued', 'delivering', 'sent']),
      failureCode: z.string().nullable(), requestId: uuid, canSendNow: z.boolean().optional(),
    })),
  }).optional(),
  live: object({
    viewerId: actorId.optional(), runs: z.array(object({ id: uuid, workspaceId: uuid.nullable() })),
    issueWorkspaceId: uuid.nullable(), questionDeadline: object({ at: z.string(), afterMs: count }).nullable(),
    revisions: z.record(z.string(), count).optional(),
  }).optional(),
  historyPage: object({ ...pageBoundary, count, latest: threadHistoryPosition.nullable(), append: z.boolean() }).optional(),
  messageUpdates: z.array(messageOutput).max(32).optional(), chunks: z.array(chunkOutput), messages: z.array(messageOutput),
  chunkCursor: object({ chain: z.string(), runId: uuid.nullable(), seq: z.number().int(), runs: count, count }).nullable(),
  chunksAppend: z.boolean(), promptOmitted: z.literal(true).optional(),
  context: threadContextUsageOutput.optional(), composerModel: contextComposerModelOutput.optional(),
  plan: z.array(object({ id: z.string(), text: z.string(), status: z.enum(['pending', 'completed', 'in_progress']) })).nullish(),
  goal: object({
    id: uuid, objective: z.string(), tokenBudget: count.nullable(), runId: uuid,
    status: z.enum(['complete', 'paused', 'stopped', 'blocked', 'active', 'usageLimited', 'budgetLimited', 'starting', 'pausing']),
    usage: object({ tokensUsed: count, timeUsedSeconds: z.number().nonnegative() }).nullable(),
  }).optional(),
  goalActions: object({ start: z.boolean(), resume: z.boolean(), claude: z.literal(true).optional() }).optional(),
  runtimeCommands: object({
    harness: z.enum(['codex', 'claude_code', 'mock', 'eve']), commands: z.array(availableCommandOutput).max(500),
    terminalSlashCommands: z.array(z.string().max(160)).max(200).optional(),
  }).nullish(),
  planAvailable: z.boolean().optional(), codexPlanEnabled: z.boolean().optional(),
}).refine(page => !page.historyPage || withinPage(page))

const threadDiffLine = z.union([
  object({ kind: z.literal('context'), old: count, new: count, text: z.string() }),
  object({ kind: z.literal('added'), old: z.null(), new: count, text: z.string() }),
  object({ kind: z.literal('removed'), old: count, new: z.null(), text: z.string() }),
])
const threadDiffBlock = z.union([
  object({ kind: z.literal('line'), line: threadDiffLine }),
  object({ kind: z.literal('unchanged'), count: z.number().int().positive() }),
])
const threadChangedFileBase = object({
  path: z.string().min(1),
  binary: z.boolean(),
  additions: count,
  deletions: count,
  blocks: z.array(threadDiffBlock),
  url: z.url().optional()
    .refine(value => {
      if (value === undefined) return true
      try { const url = new URL(value); return url.protocol === 'https:' && url.pathname.endsWith('/files') && /^#diff-[0-9a-f]{64}$/.test(url.hash) } catch { return false }
    }),
})
const threadChangedFile = z.union([
  threadChangedFileBase.extend({ status: z.literal('renamed'), previousPath: z.string().min(1) }),
  threadChangedFileBase.extend({ status: z.enum(['added', 'deleted', 'modified']), previousPath: z.null() }),
])
const threadChangesOutput = z.union([
  object({ state: z.literal('none') }),
  object({ state: z.literal('tooLarge') }),
  object({
    state: z.literal('ready'),
    changes: object({
      files: z.array(threadChangedFile).min(1),
      additions: count,
      deletions: count,
    }),
  }),
])

const artifactKind = z.enum(['markdown', 'html'])
const artifactSummary = object({
  id: uuid,
  kind: artifactKind,
  title: z.string().max(200),
  latestVersion: z.number().int().positive(),
  engine: z.enum(ARTIFACT_ENGINES),
  externalId: z.string().max(500).nullable(),
  artifactType: z.enum(RICH_ARTIFACT_TYPES).nullable(),
  embedUrl: z.string().max(2048).nullable(),
  acceptanceTaskId: uuid.nullable(),
})
const artifactListItem = artifactSummary.extend({
  runId: uuid.nullable(),
  issueId: uuid.nullable(),
  botId: uuid.nullable(),
  authorName: z.string().max(1000).nullable(),
  issueKey: z.string().max(100).nullable(),
  updatedAt: isoDateTime,
})
const artifactVersion = object({
  version: z.number().int().positive(),
  authorName: z.string().max(1000),
  authorColor: z.string().max(100).nullable(),
  authorShape: z.string().max(100).nullable(),
  authorHarness: z.string().max(100).nullable().optional(),
  createdAt: isoDateTime,
})
const artifactMedia = object({ captureId: uuid, kind: z.enum(['image', 'video']), title: z.string().max(200) })
const artifactDetail = artifactSummary.extend({
  runId: uuid.nullable(),
  issueId: uuid.nullable(),
  versions: z.array(artifactVersion),
  botId: uuid.nullable(),
  shared: z.boolean(),
  media: z.array(artifactMedia).max(40),
  issueKey: z.string().max(100).nullable(),
})

const projectPropertiesOutput = object({
  color: z.enum(['green', 'purple', 'yellow', 'gray']),
  health: z.enum(['none', 'onTrack', 'atRisk', 'offTrack']).optional(),
  members: z.array(actorId),
  labels: z.array(z.string().min(1).max(50)).max(20),
  dependencyIds: z.array(uuid).max(50),
  milestones: z.array(object({ id: uuid, name: z.string().min(1).max(200), targetDate: dateOnly, completed: z.boolean() })).max(50),
})
const workspaceProject = object({
  id: uuid,
  workspaceId: uuid,
  userId: actorId,
  leadUserId: actorId.nullable(),
  archivedAt: z.date().nullable(),
  archivedBy: actorId.nullable(),
  name: z.string().min(1).max(200),
  summary: z.string().max(500),
  description: z.string().max(50_000),
  status: z.enum(['backlog', 'planned', 'started', 'paused', 'completed', 'canceled']),
  priority: z.enum(['none', 'urgent', 'high', 'normal', 'low']),
  lead: z.string().max(255),
  team: z.string().max(100),
  startDate: dateOnly,
  targetDate: dateOnly,
  properties: projectPropertiesOutput,
  issueIds: z.array(uuid),
  revision: z.number().int().positive(),
  createdAt: z.date(),
  updatedAt: z.date(),
  createdBy: actorId,
  memberIds: z.array(actorId),
  canEditProperties: z.boolean(),
  taskCounts: object({ total: count, done: count }),
})

const actionError = z.string().min(1).max(1000)
const workspaceSwitchErrorCode = z.enum(['workspaceAccessDenied', 'workspaceAccountSwitchDenied', 'validationFailed', 'governanceDenied', 'workspaceOperationFailed'])
const workspaceSwitchResult = z.union([
  object({ ok: z.literal(true), data: object({ workspaceId: uuid.optional() }) }),
  object({ ok: z.literal(false), error: actionError, code: workspaceSwitchErrorCode }),
])

const environmentVariableName = z.string().regex(SECRET_NAME).refine(name => !isReservedEnvName(name))
const setupRecipeOutput = object({
  copyFiles: z.array(z.string().max(1000)).max(200),
  command: z.string().max(2000).optional(),
  maintenance: z.string().max(2000).optional(),
  approved: z.boolean(),
})
const environmentConfigurationOutput = object({
  baseImage: z.literal('mikka-runtime-v1').optional(),
  runtime: z.enum(['any', 'local', 'cloud']).optional(),
  harness: z.enum(['any', 'claude_code', 'codex', 'cursor']).optional(),
  setup: setupRecipeOutput.optional(),
  e2bMachineSize: z.enum(E2B_MACHINE_SIZES).nullable().optional(),
  startScript: z.string().max(2000).optional(),
  networkAccess: z.enum(['inherit', 'full', 'restricted', 'none']).optional(),
  variables: z.record(environmentVariableName, z.string().max(32_768)).optional(),
  secretIds: z.array(uuid).max(100).optional(),
  repositoryKeys: z.array(environmentRepositoryKeyOutput).max(100).optional(),
}).refine(value => !value.variables || Object.keys(value.variables).length <= 100)
const machineSize = z.enum(Object.keys(MACHINE_SIZES) as [MachineSize, ...MachineSize[]])
const environmentRow = object({
  id: uuid,
  workspaceId: uuid,
  name: z.string().min(1).max(120),
  revision: z.number().int().positive(),
  configuration: environmentConfigurationOutput,
  instructions: z.string().refine(value => [...value].length <= 2000).nullable().optional(),
  archivedAt: z.date().nullable(),
  defaultMachineSize: z.string().nullable(),
  scope: z.enum(ENVIRONMENT_SCOPES),
  ownerId: actorId.nullable(),
  repositories: z.array(environmentRepositoryOutput).max(100),
})
const projectRepositoryBinding = object({
  repositoryKey: environmentRepositoryKeyOutput,
  baseBranch: projectBranchOutput.nullable(),
  environmentId: uuid.nullable(),
  isPrimary: z.boolean(),
})
const projectResourcesOutput = object({
  policy: object({
    mode: z.enum(['inherit', 'restricted']),
    repositoryKeys: z.array(environmentRepositoryKeyOutput).max(500),
    revision: z.number().int().nonnegative(),
  }),
  environments: z.array(environmentRow),
  repositories: z.array(projectRepositoryBinding).max(100),
  environmentBindings: z.array(object({ environmentId: uuid, isDefault: z.boolean() })).max(100),
})
const secretHttpRule = object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']),
  path: z.string().min(1).max(2048),
  match: z.enum(['exact', 'prefix']),
})
const secretHttpPolicyOutput = object({
  origin: z.string().max(2048),
  header: z.enum(['authorization', 'x-api-key', 'api-key', 'x-goog-api-key']),
  prefix: z.string().max(64),
  rules: z.array(secretHttpRule).min(1).max(32),
})
const secretDeliveryOutput = z.union([
  object({ mode: z.literal('protected'), http: secretHttpPolicyOutput.optional() }),
  object({ mode: z.literal('direct'), exposeToAgent: z.literal(true), approvedBy: z.string().min(1).max(256), approvedAt: isoDateTime }),
])
const environmentView = environmentRow.omit({ workspaceId: true, archivedAt: true, defaultMachineSize: true, instructions: true }).extend({
  configuration: environmentConfigurationOutput,
  instructions: z.string().refine(value => [...value].length <= 2000),
  archived: z.boolean(),
  defaultMachineSize: machineSize.nullable(),
  canEdit: z.boolean(),
  canShare: z.boolean(),
  canUnshare: z.boolean(),
})
const environmentsOutput = object({
  environments: z.array(environmentView),
  projects: z.array(object({ id: uuid, name: z.string().min(1).max(200), revision: z.number().int().positive(), environmentId: uuid.nullable(), canEditProperties: z.boolean() })),
  canManage: z.boolean(),
  canCreatePersonal: z.boolean(),
  availableRepositories: z.array(object({ key: environmentRepositoryKeyOutput, label: z.string().min(1) })),
  availableSecrets: z.array(object({
    id: uuid,
    name: z.string().min(1).max(255),
    scopeType: z.enum(['workspace', 'repository']),
    scopeRef: z.string().max(255),
    delivery: secretDeliveryOutput,
  })).max(500),
  e2bMachineOptions: z.array(object({
    provider: z.literal('e2b'),
    pricingVersion: z.string().min(1).max(100),
    size: z.enum(E2B_MACHINE_SIZES),
    cpuCount: z.number().int().positive(),
    memoryMB: z.number().int().positive(),
    hourlyMicroUsd: z.number().int().nonnegative(),
    kind: cloudTemplateKindSchema,
  })).max(9).optional(),
})


const selectableCloudMachineSize = z.enum(['standard-1', 'standard-2', 'standard-3', 'standard-4'])
/** A stored thread preference can still name the quota-gated catalogue size even though it is never selectable. */
const knownCloudMachineSize = z.enum(['standard-1', 'standard-2', 'standard-3', 'standard-4', 'standard-4-16'])
const e2bComputeSpecOutput = object({
  provider: z.literal('e2b'),
  pricingVersion: z.string().min(1).max(100),
  size: z.enum(E2B_MACHINE_SIZES),
  cpuCount: z.number().int().min(1).max(128),
  memoryMB: z.number().int().min(256).max(1_048_576),
  // Historical lease facts: version/price may remain from an earlier rate card,
  // but provider size and observed hardware geometry are one catalogue fact.
  hourlyMicroUsd: z.number().int().nonnegative().max(1_000_000_000),
}).superRefine((compute, context) => {
  const geometry = machineSkuGeometry({ provider: 'e2b', size: compute.size })
  if (compute.cpuCount !== geometry.vcpu || compute.memoryMB !== geometry.ramGib * 1024)
    context.addIssue({ code: 'custom', path: ['cpuCount'], message: 'e2b machine size/hardware mismatch' })
})
const threadMachineOutput = object({
  kind: z.enum(['cloud', 'laptop', 'server']),
  state: z.enum(['online', 'offline', 'starting', 'running', 'paused', 'restore', 'ended', 'error']),
  name: z.string().max(200).nullable(),
  platform: z.string().max(100).nullable(),
  arch: z.string().max(100).nullable(),
  hostname: z.string().max(255).nullable(),
  lastSeenAt: isoDateTime.nullable(),
  cloud: object({
    sandboxId: z.string().min(1).max(255),
    template: z.string().min(1).max(500),
    createdAt: isoDateTime,
    endedAt: isoDateTime.nullable(),
    compute: e2bComputeSpecOutput.optional(),
  }).nullable(),
}).nullable()
const threadMachineOptionsOutput = object({
  current: knownCloudMachineSize,
  options: z.array(object({
    id: selectableCloudMachineSize,
    vcpu: z.number().positive().max(128),
    ramGib: z.number().positive().max(1024),
    hourlyUsd: z.number().positive().max(1000),
    isDefault: z.boolean(),
  }).superRefine((option, context) => {
    const catalogue = MACHINE_SIZES[option.id]
    if (option.vcpu !== catalogue.vcpu || option.ramGib !== catalogue.gib || option.hourlyUsd !== machineHourlyUsd(option.id))
      context.addIssue({ code: 'custom', path: ['vcpu'], message: 'cloud machine option/catalogue mismatch' })
  })).max(4),
})

const threadCostAmountOutput = object({
  microUsd: count,
  unpricedReceipts: count,
})
const threadFundingAmountOutput = object({
  microUsd: count,
  receipts: count,
})
const threadCostTotalsOutput = object({
  credits: threadCostAmountOutput,
  included: threadCostAmountOutput.extend({
    bySource: object({
      subscription: threadCostAmountOutput,
      api_key: threadCostAmountOutput,
    }),
  }).refine(value =>
    value.microUsd === value.bySource.subscription.microUsd + value.bySource.api_key.microUsd
    && value.unpricedReceipts === value.bySource.subscription.unpricedReceipts + value.bySource.api_key.unpricedReceipts),
  covered: threadFundingAmountOutput,
  fundingUnknown: threadFundingAmountOutput,
})
const threadSummaryMachineOutput = object({
  kind: z.enum(['cloud', 'laptop', 'server']),
  size: z.string().nullable(),
  state: z.enum(['online', 'offline', 'starting', 'running', 'paused', 'restore', 'ended', 'error']),
  e2bCompute: e2bComputeSpecOutput.optional(),
}).refine(value => value.e2bCompute === undefined || value.kind === 'cloud')
const threadSummaryOutput = object({
  cost: threadCostTotalsOutput.nullable(),
  machine: threadSummaryMachineOutput.nullable(),
  repository: z.string().nullable(),
  branch: z.string().nullable(),
  context: threadContextUsageBase.extend({
    windowTokens: z.number().int().positive().nullable(),
  }).refine(validContextUsagePartition),
}).nullable()
const compactThreadOutput = object({
  requested: z.literal(true),
  runId: uuid,
  continued: z.boolean(),
})

const botReadError = z.enum(['authRequired', 'botNotFound', 'generic', 'validationGeneric', 'workspaceAccessDenied'])
const botAliasOutput = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
const botInstructionsOutput = z.union([
  object({
    botId: uuid,
    workspaceId: uuid,
    name: z.string(),
    instructions: z.string().refine(value => [...value].length <= BOT_INSTRUCTIONS_MAX),
    charCount: count,
    maxChars: z.literal(BOT_INSTRUCTIONS_MAX),
    archived: z.boolean(),
    canEdit: z.boolean(),
    source: z.enum(['bot', 'default']),
  }).refine(value =>
    value.charCount === [...value.instructions].length
    && value.source === (value.instructions ? 'bot' : 'default')
    && value.canEdit === !value.archived),
  object({
    error: botReadError,
    params: z.undefined().optional(),
  }),
])
const botSettingsOutput = z.union([
  object({
    alias: botAliasOutput.nullable(),
    environmentId: uuid.nullable(),
    crewTarget: taskDestinationSchema.nullable(),
    defaultAgent: z.enum(BOT_DEFAULT_AGENTS).nullable(),
    defaultProfileId: uuid.nullable(),
    runsOn: botRunsOnSchema.nullable(),
    instructions: z.string().refine(value => [...value].length <= BOT_INSTRUCTIONS_MAX).optional(),
    effort: z.enum(MODEL_ROUTING_EFFORTS).nullable(),
  }),
  object({
    error: botReadError,
    params: z.undefined().optional(),
  }),
])

const taskEnvironmentViewOutput = object({
  issueId: uuid,
  environmentId: uuid.nullable(),
  environment: object({
    id: uuid,
    name: z.string().min(1).max(120),
    scope: z.enum(ENVIRONMENT_SCOPES),
    mine: z.boolean(),
  }).nullable(),
}).refine(value => value.environment === null || value.environment.id === value.environmentId)
const listTaskEnvironmentsOutput = z.union([
  object({
    tasks: z.array(taskEnvironmentViewOutput).max(200),
  }),
  object({
    error: z.enum(['authRequired', 'validationGeneric', 'workspaceAccessDenied']),
    params: z.undefined().optional(),
  }),
])

const environmentSnapshotViewOutput = object({
  id: uuid,
  revision: z.number().int().positive(),
  templateKind: z.enum(['claude', 'codex']),
  state: z.enum(['building', 'failed', 'ready', 'outdated']),
  logTail: z.string(),
  expiresAt: isoDateTime,
})
const environmentSnapshotOutput = z.union([
  object({
    enabled: z.boolean(),
    snapshot: environmentSnapshotViewOutput.nullable(),
  }).refine(value => value.enabled || value.snapshot === null),
  object({
    error: z.enum(['authRequired', 'projectEnvironmentUnavailable', 'validationGeneric', 'workspaceAccessDenied']),
    params: z.undefined().optional(),
  }),
])

const threadReadSummaryOutput = z.union([
  object({
    threadId: uuid,
    cost: threadCostTotalsOutput,
    machine: object({
      kind: z.enum(['cloud', 'laptop', 'server']),
      size: machineSize.nullable(),
      state: z.enum(['online', 'offline', 'starting', 'running', 'paused', 'restore', 'ended', 'error']),
    }).nullable(),
    repo: object({
      key: z.string().min(1),
      name: z.string(),
    }).nullable(),
    branch: z.string().nullable(),
    context: object({
      estimated: z.literal(true),
      used: count,
      max: z.number().int().positive().nullable(),
      model: z.string().nullable(),
    }),
  }),
  object({
    error: z.literal('runNotFound'),
  }),
])
const threadMachineMetricsOutput = object({
  at: isoDateTime,
  cpuCount: z.number().nonnegative(),
  cpuUsedPct: z.number().nonnegative(),
  memUsed: z.number().nonnegative(),
  memTotal: z.number().nonnegative(),
  diskUsed: z.number().nonnegative(),
  diskTotal: z.number().nonnegative(),
}).nullable()

const readBatchItem = z.union([
  object({ ok: z.literal(true), result: z.unknown() }),
  object({ ok: z.literal(false), status: z.number().int().min(400).max(599), error: object({ code: z.string().min(1).max(200) }) }),
])

const authOnlyFailureOutput = object({
  error: z.literal('authRequired'),
  params: z.undefined().optional(),
})
const workspaceReadFailureOutput = object({
  error: z.enum(['authRequired', 'workspaceAccessDenied', 'validationGeneric', 'generic']),
  params: z.undefined().optional(),
})
const secretsReadFailureOutput = object({
  error: z.enum(['authRequired', 'workspaceAccessDenied', 'validationGeneric', 'generic', 'secretPermissionDenied', 'secretsUnavailable']),
  params: z.undefined().optional(),
})

const passwordStatusOutput = z.union([
  object({ hasPassword: z.boolean() }),
  authOnlyFailureOutput,
])
const signedInDeviceOutput = object({
  id: z.string().min(1).max(200),
  label: z.string().max(200).nullable(),
  client: z.string().max(100).nullable(),
  os: z.string().max(100).nullable(),
  app: z.boolean(),
  current: z.boolean(),
  createdAt: isoDateTime,
  lastActiveAt: isoDateTime,
})
const listSessionsOutput = z.union([
  object({ sessions: z.array(signedInDeviceOutput) }),
  authOnlyFailureOutput,
])
const passkeySummaryOutput = object({
  id: z.string().min(1).max(200),
  name: z.string().max(200).nullable(),
  providerName: z.string().max(200).nullable(),
  deviceType: z.string().max(100),
  backedUp: z.boolean(),
  transports: z.array(z.string().max(100)),
  createdAt: isoDateTime.nullable(),
  aaguid: z.string().max(100).nullable(),
})
const listPasskeysOutput = z.union([
  object({ passkeys: z.array(passkeySummaryOutput) }),
  object({ error: z.enum(['authRequired', 'twoFactorRequired', 'passkeyNotFound', 'validationGeneric']) }),
])
const personalAccessTokenOutput = object({
  id: uuid,
  name: z.string().min(1).max(PAT_NAME_MAX),
  hint: z.string().min(1).max(16),
  scopes: z.array(z.enum(API_SCOPES)).max(API_SCOPES.length),
  legacy: z.boolean(),
  createdAt: isoDateTime,
  expiresAt: isoDateTime.nullable(),
  lastUsedAt: isoDateTime.nullable(),
  rotatedAt: isoDateTime.nullable(),
  expired: z.boolean(),
})
const listAccessTokensOutput = z.union([
  z.array(personalAccessTokenOutput),
  workspaceReadFailureOutput,
])
const timeZoneSettingOutput = object({
  timeZone: z.string().min(1).max(64).nullable(),
  source: z.enum(['auto', 'manual']),
  detected: z.string().min(1).max(64).nullable(),
})
const timeZoneWriteOutput = z.union([
  timeZoneSettingOutput, authOnlyFailureOutput,
  object({ error: z.literal('timeZoneInvalid'), params: z.undefined().optional() }),
])
const preferencesOutput = object({
  archiveIdleAfterDays: z.literal([...archiveIdleDays]),
  proactive: z.boolean(),
  pushDecide: z.boolean(),
  pushReview: z.boolean(),
  pushFinished: z.boolean(),
  pushBriefing: z.boolean(),
  organizationInvitationEmails: z.boolean(),
  pushWhen: z.enum(['always', 'away']),
  memoryEnabled: z.boolean(),
  sendKey: z.enum(SEND_KEYS),
  personalInstructions: z.string().refine(value => [...value].length <= 2000),
  dailySuggestions: z.boolean(),
}).refine(value => !value.dailySuggestions || value.memoryEnabled)

const sharePolicyOutput = z.union([
  object({ allowed: z.boolean(), canEdit: z.boolean() }),
  workspaceReadFailureOutput,
])
const creditShareOutput = z.union([
  object({ mine: z.boolean(), canShare: z.boolean(), sharers: z.array(z.string()), admin: z.boolean() }),
  workspaceReadFailureOutput,
])
const paymentDesignationOutput = z.union([
  object({
    mine: z.boolean(),
    payerName: z.string().nullable(),
    graceUntil: isoDateTime.nullable(),
    canDesignate: z.boolean(),
    admin: z.boolean(),
  }),
  workspaceReadFailureOutput,
])
const cardVerificationStatusOutput = z.union([
  object({
    status: z.enum(['unavailable', 'unverified', 'pending', 'verified']),
    last4: z.string().regex(/^\d{4}$/).nullable(),
    allowance: z.enum(['granted', 'claimed_elsewhere']).nullable(),
    remainingAllowanceMicroUsd: z.number().nonnegative(),
    remainingAllowancePoints: z.number().nonnegative(),
  }),
  workspaceReadFailureOutput,
])
const appPolicyOutput = z.union([
  object({
    apps: z.array(object({
      app: z.string().regex(TOOLKIT_SLUG),
      access: z.enum(['allow', 'deny']),
    })),
    canEdit: z.boolean(),
    connectedUnavailable: z.literal(true).optional(),
  }),
  workspaceReadFailureOutput,
])
const threadTitleTriggersOutput = z.enum(THREAD_TITLE_TRIGGERS as [ThreadTitleTriggers, ...ThreadTitleTriggers[]])
const threadTitleSettingsOutput = z.union([
  object({
    workspace: object({ instructions: z.string(), triggers: threadTitleTriggersOutput }),
    mine: object({ instructions: z.string(), triggers: threadTitleTriggersOutput.nullable() }),
    admin: z.boolean(),
  }),
  workspaceReadFailureOutput,
])
const issuePrefixStateOutput = object({
  prefix: z.string().min(1).max(20),
  saved: z.string().min(1).max(20).nullable(),
  suggested: z.string().min(1).max(20),
  teamKeys: z.array(z.string().min(1).max(20)),
})

const e2bKeyCapabilityOutput = z.union([
  object({
    canEdit: z.boolean(),
    configured: z.boolean(),
    byoEnabled: z.boolean(),
    lastErrorCode: z.enum(['invalid', 'rate_limited', 'template_unavailable', 'unavailable']).nullable(),
    lastErrorAt: isoDateTime.nullable(),
  }),
  secretsReadFailureOutput,
])
const workspaceSecretViewOutput = object({
  id: uuid,
  name: z.string().min(1).max(255),
  kind: z.enum(['secret', 'env']),
  scopeType: z.enum(['workspace', 'repository', 'thread']),
  scopeRef: z.string().max(255),
  note: z.string(),
  delivery: secretDeliveryOutput.optional(),
  updatedBy: z.string(),
  updatedAt: isoDateTime,
})
const listWorkspaceSecretsOutput = z.union([
  object({ secrets: z.array(workspaceSecretViewOutput), role: z.enum(['admin', 'member']) }),
  secretsReadFailureOutput,
])
const userSecretViewOutput = object({
  id: uuid,
  name: z.string().min(1).max(255),
  kind: z.enum(['secret', 'env']),
  note: z.string(),
  updatedAt: isoDateTime,
  delivery: secretDeliveryOutput.optional(),
})
const listUserSecretsOutput = z.union([
  object({ secrets: z.array(userSecretViewOutput) }),
  secretsReadFailureOutput,
])
const codeReviewRepositoriesOutput = z.union([
  object({
    workspaceId: uuid,
    repositories: z.array(object({
      repository: z.string().min(1),
      enabled: z.boolean(),
      updatedAt: isoDateTime,
    })),
    availableRepositories: z.array(z.string().min(1)),
  }),
  workspaceReadFailureOutput,
])
const telegramIntegrationStatusOutput = object({
  configured: z.boolean(),
  botUsername: z.string().min(1).nullable(),
  connected: z.boolean(),
  telegramUserName: z.string().nullable(),
  linkedAt: isoDateTime.nullable(),
})
const workspaceGeneralOutput = z.union([
  object({
    id: uuid,
    name: z.string().min(1).max(200),
    slug: z.string().min(1).max(100).nullable(),
    icon: z.string().max(2048).nullable(),
    taskPrefix: z.string().min(1).max(20).nullable(),
    canEdit: z.boolean(),
    canTransfer: z.boolean(),
    personal: z.boolean(),
  }),
  workspaceReadFailureOutput,
])

const taskListViewCountsOutput = object({
  forYou: count,
  assigned: count,
  created: count,
  mentioned: count,
  all: count,
})
const machineListPriceTermOutput = object({
  version: z.string().min(1).max(100),
  effectiveFrom: isoDateTime,
  effectiveUntil: isoDateTime.nullable(),
  minimumPrepaidSeconds: z.number().int().positive(),
})
const machineListPriceOutput = z.union([
  machineListPriceTermOutput.extend({ basis: z.literal('provisioned_hour'), hourlyMicroUsd: count }),
  machineListPriceTermOutput.extend({ basis: z.literal('active_cpu'), fixedHourlyMicroUsd: count, activeVcpuHourlyMicroUsd: count }),
])
const threadModelCostOutput = object({
  model: z.string().min(1),
  calls: count,
  inputTokens: count,
  outputTokens: count,
  bySource: object({
    credits: threadCostAmountOutput,
    subscription: threadCostAmountOutput,
    api_key: threadCostAmountOutput,
  }),
  covered: threadFundingAmountOutput,
  fundingUnknown: threadFundingAmountOutput,
})
const threadMachineCostOutput = object({
  provider: z.enum(['cloudflare', 'e2b']).nullable(),
  size: z.union([knownCloudMachineSize, z.enum(E2B_MACHINE_SIZES)]).nullable(),
  vcpu: z.number().positive().nullable(),
  ramGib: z.number().positive().nullable(),
  pricingSource: z.enum(['cloudflare_legacy_memory', 'cloudflare_cgroup_list', 'e2b_provisioned_list']).nullable(),
  pricingVersion: z.string().min(1).max(100).nullable(),
  catalogueListPrice: machineListPriceOutput.nullable(),
  billing: z.enum(['metered', 'unknown_size', 'unbilled']),
  seconds: z.number().nonnegative(),
  activeVcpuMs: z.number().nonnegative().optional(),
  meteredMicroUsd: count.nullable(),
  chargedMicroUsd: count,
  coveredMicroUsd: count,
  fundingUnknownMicroUsd: count,
  unpricedReceipts: count,
})
const readThreadCostOutput = z.union([
  object({ threadId: uuid, groupBy: z.literal('thread'), totals: threadCostTotalsOutput }),
  object({ threadId: uuid, groupBy: z.literal('model'), totals: threadCostTotalsOutput, models: z.array(threadModelCostOutput) }),
  object({ threadId: uuid, groupBy: z.literal('machine'), totals: threadCostTotalsOutput, machines: z.array(threadMachineCostOutput) }),
  object({ error: z.literal('runNotFound') }),
])

/** Producer-owned output contracts for the vertical slices whose clients already
 * depend on a stable wire shape. Actions absent from this map are legacy unfrozen
 * outputs tracked by scripts/check-desktop-output-schemas.mjs; new RPC actions
 * may not enter that unfrozen set. */
export const desktopActionOutputSchemas: Partial<Record<DesktopActionName, z.ZodType>> = {
  'desktop.session': desktopSession.nullable(),
  'desktop.accounts': z.array(object({ id: z.string().min(1).max(200), providerId: z.string().min(1).max(200) })).max(100),
  'desktop.bootstrap': desktopBootstrap,
  'account.getPasswordStatus': passwordStatusOutput,
  'account.listSessions': listSessionsOutput,
  'passkeys.listPasskeys': listPasskeysOutput,
  'tokens.listAccessTokens': listAccessTokensOutput,
  'preferences.getPreferences': preferencesOutput,
  'preferences.getTimeZoneSetting': z.union([timeZoneSettingOutput, authOnlyFailureOutput]),
  'preferences.reportTimeZone': timeZoneWriteOutput,
  'preferences.setTimeZone': timeZoneWriteOutput,
  'personal-policy.getSharePolicy': sharePolicyOutput,
  'personal-policy.getCreditShare': creditShareOutput,
  'personal-policy.getPaymentDesignation': paymentDesignationOutput,
  'billing.cardVerificationStatus': cardVerificationStatusOutput,
  'app-policy.getAppPolicy': appPolicyOutput,
  'thread-title-settings.getThreadTitleSettings': threadTitleSettingsOutput,
  'issue-prefix.getIssuePrefixState': issuePrefixStateOutput,
  'workspace-secrets.getE2BKeyCapability': e2bKeyCapabilityOutput,
  'workspace-secrets.listSecrets': listWorkspaceSecretsOutput,
  'user-secrets.listMySecrets': listUserSecretsOutput,
  'review-settings.getCodeReviewRepositories': codeReviewRepositoriesOutput,
  'telegram.getTelegramIntegrationStatus': telegramIntegrationStatusOutput,
  'workspace-settings.getWorkspaceGeneral': workspaceGeneralOutput,
  'workspace.switchWorkspace': workspaceSwitchResult,
  'projects.listWorkspaceProjects': z.array(workspaceProject),
  'project-resources.listProjectResources': projectResourcesOutput,
  'environments.getSnapshot': environmentSnapshotOutput,
  'environments.listEnvironments': environmentsOutput,
  'environments.listTaskEnvironments': listTaskEnvironmentsOutput,
  'bots.getBotInstructions': botInstructionsOutput,
  'bots.getBotSettings': botSettingsOutput,
  'issues.countAssignedWorkspaceTasks': object({ count }),
  'issues.createTaskOnly': createTaskOnlyOutput,
  'issues.getDispatchedTaskReceipt': dispatchedTaskReceipt.nullable(),
  'task-list.countTaskListViews': taskListViewCountsOutput,
  'task-list.listUnreadTaskIds': z.array(uuid),
  'list-views.listPullPins': z.array(z.string().min(1).max(500)).max(200),
  'task-runs.readThreadCost': readThreadCostOutput,
  'team-relations.getIssueTeam': uuid.nullable(),
  'agents.replyToThread': sendIssueThreadReplyOutput,
  'agents.sendIssueThreadReply': sendIssueThreadReplyOutput,
  'agents.startThread': object({ threadId: uuid, duplicate: z.boolean() }),
  'agents.getIssueThread': threadDetailOutput,
  'agents.getOlderIssueThread': olderThreadOutput,
  'agents.listThreadPulls': z.array(pullOutput).max(THREAD_PULL_PAGE_SIZE).nullable(),
  'agents.setThreadPullMergeWhenReady': pullIntentOutput,
  'agents.syncThreadPullMerges': z.array(pullOutcome).max(THREAD_PULL_PAGE_SIZE).nullable(),
  'task-runs.findThreadReferences': z.array(referenceOutput).max(56),
  'task-runs.listConversations': conversationPage,
  'agents.stopRun': object({ stoppedRunIds: z.array(uuid).max(500) }),
  'agents.stopThread': object({ stoppedRunIds: z.array(uuid).length(1) }),
  'agents.compactThread': compactThreadOutput,
  'agents.getIssueThreadContext': threadContextUsageOutput,
  'agents.getThreadContextStats': threadContextStatsOutput,
  'agents.getThreadCommands': threadCommandsOutput,
  'agents.getThreadInstructions': z.string(),
  'agents.getThreadMachine': threadMachineOutput,
  'agents.getThreadMachineOptions': threadMachineOptionsOutput,
  'agents.getThreadName': z.string().nullable(),
  'agents.getThreadSummary': threadSummaryOutput,
  'agents.getThreadChanges': threadChangesOutput,
  'agents.getThreadTurnChanges': threadChangesOutput,
  'artifacts.listArtifacts': z.array(artifactListItem).max(200),
  'artifacts.listRunArtifacts': z.array(artifactListItem).max(200),
  'artifacts.listTaskArtifacts': z.array(artifactListItem).max(200),
  'artifacts.getArtifact': artifactDetail.extend({ live: object({ ownerId: z.string().min(1).max(200), workspaceId: uuid }) }).nullable(),
  'artifacts.getArtifactText': z.string().nullable(),
  'task-runs.readThreadMachineMetrics': threadMachineMetricsOutput,
  'task-runs.readThreadSummary': threadReadSummaryOutput,
  'desktop.readBatch': z.array(readBatchItem).min(1).max(16),
}

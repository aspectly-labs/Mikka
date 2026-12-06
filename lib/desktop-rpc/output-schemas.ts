import { z } from 'zod'
import { ARTIFACT_ENGINES, RICH_ARTIFACT_TYPES } from '@mikka/protocol/open-artifact'
import { AVAILABLE_COMMAND_SOURCES } from '@mikka/protocol/slash-commands'
import { CONTEXT_SEGMENT_KEYS, PROMPT_BUDGET_TOKENS } from '@/lib/context-usage'
import { ENVIRONMENT_REPOSITORY_CLONES, ENVIRONMENT_SCOPES } from '@/lib/project-resources/contracts'
import { isReservedEnvName, SECRET_NAME } from '@/lib/secrets/format'
import { MACHINE_SIZES, machineHourlyUsd, machineSkuGeometry, type MachineSize } from '@/lib/cloud-computer/machine-pricing'
import { E2B_MACHINE_SIZES } from '@/lib/cloud-computer/e2b-template-pricing'
import { cloudTemplateKindSchema } from '@/lib/cloud-template-models'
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

const threadMachineDetailOutput = object({
  state: z.enum(['starting', 'running', 'paused', 'ended', 'error']),
  spec: object({
    sandboxId: z.string().nullable(),
    snapshotId: z.string(),
    filesystemSnapshotId: z.string().nullable(),
    deviceId: uuid.nullable(),
    repoId: uuid.nullable(),
    targetId: z.string().nullable(),
  }),
  metrics: object({
    epoch: count,
    lastActiveAt: isoDateTime,
    createdAt: isoDateTime,
    endedAt: isoDateTime.nullable(),
    workerLeaseUntil: isoDateTime.nullable(),
  }),
  keepAwake: z.boolean(),
  repo: object({
    name: z.string(),
    baseBranch: z.string().nullable(),
    remoteUrl: z.string().nullable(),
  }).nullable(),
  worktreePath: z.string().nullable(),
}).nullable()

const threadUploadDownloadUrlOutput = object({
  downloadUrl: z.string().nullable(),
}).nullable()

const deviceReadError = z.enum(['authRequired', 'deviceNotFound', 'generic', 'validationGeneric', 'workspaceAccessDenied'])
const deviceMigrationPolicyCapabilityOutput = object({
  available: z.literal(false),
  reason: z.literal('machine_migration_not_supported'),
  preserves: z.tuple([z.literal('repository_checkpoint')]),
  excludes: z.tuple([
    z.literal('process_memory'),
    z.literal('native_session'),
    z.literal('ignored_files'),
    z.literal('credentials'),
  ]),
})
const devicePolicyOutput = z.union([
  object({
    deviceId: uuid,
    source: z.literal('device'),
    schedulingEnabled: z.boolean(),
    computerUseEnabled: z.boolean(),
    scheduling: object({
      enabled: z.boolean(),
      maxConcurrentRuns: count,
      activeRuns: count,
      availableSlots: count,
    }),
    computerUse: object({
      enabled: z.boolean(),
      mode: z.enum(['allow', 'deny']),
      installed: z.boolean(),
      version: z.string().nullable(),
    }),
    migration: deviceMigrationPolicyCapabilityOutput,
  }).refine(value =>
    value.schedulingEnabled === value.scheduling.enabled
    && value.computerUseEnabled === value.computerUse.enabled
    && value.computerUse.mode === (value.computerUse.enabled ? 'allow' : 'deny')
    && value.scheduling.availableSlots <= Math.max(0, value.scheduling.maxConcurrentRuns - value.scheduling.activeRuns)
    && (value.scheduling.enabled || value.scheduling.availableSlots === 0)),
  object({
    error: deviceReadError,
    params: z.undefined().optional(),
  }),
])

const deviceRepositorySetupOutput = object({
  command: z.string().nullable(),
  copyFiles: z.array(z.string().max(1000)).max(200),
  approved: z.boolean(),
})
const deviceRepositoryItemOutput = object({
  id: uuid,
  deviceId: uuid,
  repoKey: z.string().min(1),
  repoPath: z.string().min(1),
  remoteUrl: z.string().nullable(),
  localPath: z.string().nullable(),
  baseBranch: z.string().nullable(),
  verifyCommand: z.string().nullable(),
  setup: deviceRepositorySetupOutput.nullable(),
  createdAt: isoDateTime,
})
const deviceRepositoryListOutput = z.union([
  object({
    deviceId: uuid,
    source: z.literal('device'),
    repositories: z.array(deviceRepositoryItemOutput),
  }),
  object({
    error: deviceReadError,
    params: z.undefined().optional(),
  }),
])

const threadWorkspaceOutput = z.union([
  object({
    threadId: uuid,
    workspaceId: uuid,
    liveRunId: uuid,
    checkout: object({
      runId: uuid,
      repoId: uuid,
      key: z.string().nullable(),
      name: z.string().nullable(),
    }).nullable(),
    machine: object({
      kind: z.enum(['cloud', 'laptop', 'server']),
      state: z.enum(['online', 'offline', 'starting', 'running', 'paused', 'restore', 'ended', 'error']),
      size: machineSize.nullable(),
      name: z.string().max(200).nullable(),
      startedAt: isoDateTime.nullable(),
      endedAt: isoDateTime.nullable(),
      e2bCompute: e2bComputeSpecOutput.optional(),
    }).refine(value => value.e2bCompute === undefined || value.kind === 'cloud').nullable(),
    environment: object({
      id: z.string().min(1),
      name: z.string(),
      runtime: z.string(),
      setup: object({
        command: z.string().nullable(),
        copyFiles: z.array(z.string()),
        approved: z.boolean(),
      }).nullable(),
      repositories: z.array(z.string()),
    }).nullable(),
    uploads: z.array(object({
      id: uuid,
      name: z.string(),
      mediaType: z.string(),
      size: count,
      createdAt: isoDateTime,
    })).max(200),
  }),
  object({
    error: z.literal('runNotFound'),
  }),
])

const e2bKeyCapabilityOutput = z.union([
  object({
    canEdit: z.boolean(),
    configured: z.boolean(),
    byoEnabled: z.boolean(),
    lastErrorCode: z.string().nullable(),
    lastErrorAt: isoDateTime.nullable(),
  }).refine(value =>
    value.canEdit === value.byoEnabled
    && (value.byoEnabled || (!value.configured && value.lastErrorCode === null && value.lastErrorAt === null))
    && (value.configured || (value.lastErrorCode === null && value.lastErrorAt === null))),
  object({
    error: z.enum(['authRequired', 'generic', 'secretPermissionDenied', 'secretsUnavailable', 'validationGeneric', 'workspaceAccessDenied']),
    params: z.undefined().optional(),
  }),
])

const readBatchItem = z.union([
  object({ ok: z.literal(true), result: z.unknown() }),
  object({ ok: z.literal(false), status: z.number().int().min(400).max(599), error: object({ code: z.string().min(1).max(200) }) }),
])

/** Producer-owned output contracts for the vertical slices whose clients already
 * depend on a stable wire shape. Actions absent from this map are legacy unfrozen
 * outputs tracked by scripts/check-desktop-output-schemas.mjs; new RPC actions
 * may not enter that unfrozen set. */
export const desktopActionOutputSchemas: Partial<Record<DesktopActionName, z.ZodType>> = {
  'desktop.session': desktopSession.nullable(),
  'desktop.accounts': z.array(object({ id: z.string().min(1).max(200), providerId: z.string().min(1).max(200) })).max(100),
  'desktop.bootstrap': desktopBootstrap,
  'workspace.switchWorkspace': workspaceSwitchResult,
  'projects.listWorkspaceProjects': z.array(workspaceProject),
  'project-resources.listProjectResources': projectResourcesOutput,
  'environments.listEnvironments': environmentsOutput,
  'issues.createTaskOnly': createTaskOnlyOutput,
  'issues.getDispatchedTaskReceipt': dispatchedTaskReceipt.nullable(),
  'agents.sendIssueThreadReply': sendIssueThreadReplyOutput,
  'agents.stopRun': object({ stoppedRunIds: z.array(uuid).max(500) }),
  'agents.compactThread': compactThreadOutput,
  'agents.getIssueThreadContext': threadContextUsageOutput,
  'agents.getThreadContextStats': threadContextStatsOutput,
  'agents.getThreadCommands': threadCommandsOutput,
  'agents.getThreadInstructions': z.string(),
  'agents.getThreadMachine': threadMachineOutput,
  'agents.getThreadMachineDetail': threadMachineDetailOutput,
  'agents.getThreadMachineOptions': threadMachineOptionsOutput,
  'agents.getThreadName': z.string().nullable(),
  'agents.getThreadSummary': threadSummaryOutput,
  'agents.getThreadChanges': threadChangesOutput,
  'agents.getThreadTurnChanges': threadChangesOutput,
  'agents.getThreadUploadDownloadUrl': threadUploadDownloadUrlOutput,
  'artifacts.listArtifacts': z.array(artifactListItem).max(200),
  'artifacts.listRunArtifacts': z.array(artifactListItem).max(200),
  'artifacts.listTaskArtifacts': z.array(artifactListItem).max(200),
  'artifacts.getArtifact': artifactDetail.extend({ live: object({ ownerId: z.string().min(1).max(200), workspaceId: uuid }) }).nullable(),
  'artifacts.getArtifactText': z.string().nullable(),
  'devices.getPolicy': devicePolicyOutput,
  'devices.listRepositories': deviceRepositoryListOutput,
  'task-runs.readThreadWorkspace': threadWorkspaceOutput,
  'workspace-secrets.getE2BKeyCapability': e2bKeyCapabilityOutput,
  'desktop.readBatch': z.array(readBatchItem).min(1).max(16),
}

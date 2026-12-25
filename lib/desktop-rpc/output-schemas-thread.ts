import { z } from 'zod'
import { ARTIFACT_ENGINES, RICH_ARTIFACT_TYPES } from '@mikka/protocol/open-artifact'
import { AVAILABLE_COMMAND_SOURCES } from '@mikka/protocol/slash-commands'
import { CONTEXT_SEGMENT_KEYS, PROMPT_BUDGET_TOKENS } from '@/lib/context-usage'
import { MACHINE_SIZES, machineHourlyUsd, machineSkuGeometry } from '@/lib/cloud-computer/machine-pricing'
import { E2B_MACHINE_SIZES } from '@/lib/cloud-computer/e2b-template-pricing'
import { count, isoDateTime, machineSize, object, uuid } from './output-schemas-primitives'

export const dispatchedTaskReceipt = object({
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
export const createTaskOnlyOutput = z.union([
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
export const sendIssueThreadReplyOutput = z.union([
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
export const threadCommandsOutput = object({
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
export const threadContextUsageOutput = threadContextUsageBase.refine(validContextUsagePartition)
export const threadContextStatsOutput = object({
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
      try {
        const url = new URL(value)
        return url.protocol === 'https:' && url.pathname.endsWith('/files') && /^#diff-[0-9a-f]{64}$/.test(url.hash)
      } catch {
        // boundary-fallback: new URL() throws TypeError on malformed URL strings; refine returns false to reject invalid wire URLs
        return false
      }
    }),
})
const threadChangedFile = z.union([
  threadChangedFileBase.extend({ status: z.literal('renamed'), previousPath: z.string().min(1) }),
  threadChangedFileBase.extend({ status: z.enum(['added', 'deleted', 'modified']), previousPath: z.null() }),
])
export const threadChangesOutput = z.union([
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
export const artifactListItem = artifactSummary.extend({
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
export const artifactDetail = artifactSummary.extend({
  runId: uuid.nullable(),
  issueId: uuid.nullable(),
  versions: z.array(artifactVersion),
  botId: uuid.nullable(),
  shared: z.boolean(),
  media: z.array(artifactMedia).max(40),
  issueKey: z.string().max(100).nullable(),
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
export const threadMachineOutput = object({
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
export const threadMachineOptionsOutput = object({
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
export const threadSummaryOutput = object({
  cost: threadCostTotalsOutput.nullable(),
  machine: threadSummaryMachineOutput.nullable(),
  repository: z.string().nullable(),
  branch: z.string().nullable(),
  context: threadContextUsageBase.extend({
    windowTokens: z.number().int().positive().nullable(),
  }).refine(validContextUsagePartition),
}).nullable()
export const compactThreadOutput = object({
  requested: z.literal(true),
  runId: uuid,
  continued: z.boolean(),
})

export const threadReadSummaryOutput = z.union([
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
export const threadMachineMetricsOutput = object({
  at: isoDateTime,
  cpuCount: z.number().nonnegative(),
  cpuUsedPct: z.number().nonnegative(),
  memUsed: z.number().nonnegative(),
  memTotal: z.number().nonnegative(),
  diskUsed: z.number().nonnegative(),
  diskTotal: z.number().nonnegative(),
}).nullable()

export const taskListViewCountsOutput = object({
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
export const readThreadCostOutput = z.union([
  object({ threadId: uuid, groupBy: z.literal('thread'), totals: threadCostTotalsOutput }),
  object({ threadId: uuid, groupBy: z.literal('model'), totals: threadCostTotalsOutput, models: z.array(threadModelCostOutput) }),
  object({ threadId: uuid, groupBy: z.literal('machine'), totals: threadCostTotalsOutput, machines: z.array(threadMachineCostOutput) }),
  object({ error: z.literal('runNotFound') }),
])

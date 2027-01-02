import { z } from 'zod'
import { gitFrozen, gitStatus } from '@mikka/protocol/coding-workspace-git'
import { HARNESSES, SUBSCRIPTION_PREFLIGHT_FAILURES } from '@mikka/protocol/harness'
import { SELECTABLE_MACHINE_SIZES } from '@/lib/cloud-computer/machine-pricing'
import { MODEL_ROUTING_EFFORTS } from '@/lib/model-routing'
import {
  actionErrorParams,
  count,
  isoDateTime,
  listLiveReadOutput,
  object,
  uuid,
} from './output-schemas-primitives'

const effortEnum = z.enum(MODEL_ROUTING_EFFORTS)
const harnessEnum = z.enum(HARNESSES)

const localModelOutput = object({
  model: z.string().min(1),
  efforts: z.array(effortEnum),
  defaultEffort: effortEnum.nullable(),
})

const harnessInfoOutput = object({
  harness: harnessEnum,
  installed: z.boolean(),
  localCli: z.literal(true).optional(),
  models: z.array(z.string().min(1).max(128)).max(500).optional(),
  modelSlots: z.array(object({
    slot: z.string().min(1).max(128),
    model: z.string().min(1).max(128),
    name: z.string().min(1).max(200),
    efforts: z.array(effortEnum).max(5).optional(),
    defaultEffort: effortEnum.optional(),
  })).max(500).optional(),
  defaultModelSlot: z.string().min(1).max(128).optional(),
  coordinator: z.boolean().optional(),
  subscriptionBroker: z.literal(true).optional(),
  subscriptionModelCatalogue: z.literal(true).optional(),
  subscriptionPreflight: z.enum(SUBSCRIPTION_PREFLIGHT_FAILURES).optional(),
  computerBroker: z.literal(true).optional(),
  toolApproval: z.literal(true).optional(),
  activeTurnSteer: z.literal(true).optional(),
  codexGoal: z.literal(true).optional(),
  codexGoalResume: z.literal(true).optional(),
  claudeGoal: z.literal(true).optional(),
  sandboxBlocked: object({
    missing: z.array(z.string().min(1).max(64)).max(8),
    reason: z.enum(['userns_restricted']).optional(),
    detail: z.string().max(300).optional(),
  }).optional(),
  version: z.string().nullable(),
  localModels: z.array(localModelOutput).optional(),
})

const deviceRepoViewOutput = object({
  id: uuid,
  repoPath: z.string(),
  baseBranch: z.string().nullable(),
  verifyCommand: z.string().nullable(),
})

const deviceViewOutput = object({
  id: uuid,
  name: z.string(),
  description: z.string().nullable().optional(),
  deviceType: z.enum(['laptop', 'server']),
  hostname: z.string().nullable(),
  platform: z.string().nullable(),
  arch: z.string().nullable(),
  harnesses: z.array(harnessInfoOutput),
  online: z.boolean(),
  presenceReason: z.enum(['online', 'never_seen', 'future_heartbeat', 'heartbeat_expired']).optional(),
  offlineDays: z.number().int().nonnegative().nullable().optional(),
  enabled: z.boolean(),
  lastSeenAt: z.date().nullable(),
  repos: z.array(deviceRepoViewOutput),
})

export const listDevicesOutput = z.array(deviceViewOutput)

export const pollDevicesOutput = object({
  devices: z.array(deviceViewOutput),
  live: listLiveReadOutput,
  presenceFallback: z.literal(false),
})

export const createDeviceTokenOutput = z.union([
  object({ token: z.string().min(1) }),
  object({
    error: z.enum(['authRequired', 'deviceNameTooLong', 'tokenCreateFailed', 'SESSION_NOT_FRESH']),
    params: z.undefined().optional(),
  }),
])

export const setDeviceEnabledOutput = z.union([
  object({ success: z.literal(true) }),
  object({
    error: z.enum(['authRequired', 'deviceNotFound', 'deviceSaveFailed']),
    params: z.undefined().optional(),
  }),
])

export const renameDeviceOutput = z.union([
  object({ id: uuid, name: z.string().min(1) }),
  object({
    error: z.enum(['authRequired', 'deviceNotFound', 'validationNameRequired', 'deviceNameTooLong']),
    params: z.undefined().optional(),
  }),
])

export const setDeviceDescriptionOutput = z.union([
  object({ id: uuid, description: z.string().nullable() }),
  object({
    error: z.enum(['authRequired', 'deviceNotFound', 'agentInvalidInput']),
    params: z.undefined().optional(),
  }),
])

export const removeDeviceOutput = z.union([
  object({ id: uuid, revokedTokens: count, uninstall: z.enum(['queued', 'not_possible']) }),
  object({
    error: z.enum(['authRequired', 'deviceNotFound', 'deviceHasActiveRuns']),
    params: z.undefined().optional(),
  }),
])

export const sendDeviceCommandOutput = z.union([
  object({ id: uuid }),
  object({
    error: z.enum(['authRequired', 'deviceNotFound']),
    params: z.undefined().optional(),
  }),
])

export const listAgentsOutput = z.array(object({
  id: uuid,
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  harness: harnessEnum,
  deviceId: uuid.nullable(),
  deviceName: z.string().nullable(),
}))

export const findThreadIssueOutput = object({
  issueId: uuid.nullable(),
  threadId: uuid,
}).nullable()

export const listThreadEnvVarsOutput = object({
  env: z.array(object({
    id: uuid,
    name: z.string().min(1),
    note: z.string(),
    updatedAt: z.date(),
  })),
})

export const setThreadEnvVarOutput = object({
  env: object({
    id: uuid,
    name: z.string().min(1),
  }),
})

export const deleteThreadEnvVarOutput = object({ deleted: z.literal(true) })

export const setThreadMachineSizeOutput = object({
  machineSize: z.enum(SELECTABLE_MACHINE_SIZES),
})

export const mentionThreadBotOutput = object({
  dispatched: z.literal(true),
  eventId: uuid.nullable(),
})

export const resumeQuotaPausedRunOnCreditsOutput = object({ runId: uuid })

export const resumeAllQuotaPausedOnCreditsOutput = z.array(object({
  runId: uuid,
  continued: uuid.nullable(),
}))

export const retryAllQuotaPausedRunsOutput = z.array(object({
  runId: uuid,
  retried: z.boolean(),
}))

export const btwIssueThreadMessageOutput = object({
  stored: z.literal(true),
  sideThreadId: uuid,
})

export const setThreadCodexPlanOutput = object({ enabled: z.boolean() })

const goalFailureOutput = object({
  error: z.enum([
    'authRequired',
    'issueNotFound',
    'runNotFound',
    'threadCannotContinue',
    'threadDeliveryUnavailable',
    'validationGeneric',
    'workspaceAccessDenied',
  ]),
  params: z.undefined().optional(),
})

export const pauseThreadGoalOutput = z.union([
  object({ requested: z.literal(true) }),
  goalFailureOutput,
])

export const clearThreadGoalOutput = z.union([
  object({ cleared: z.literal(true) }),
  goalFailureOutput,
])

const resumeGoalFailureOutput = object({
  error: z.enum([
    'agentHarnessMissing',
    'agentNoDevice',
    'agentRepoMissing',
    'authRequired',
    'executionAccountUnavailable',
    'factoryQuestionNeedsAnswerTool',
    'issueNotFound',
    'messageRequired',
    'planTaskRequired',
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
  ]),
  params: actionErrorParams.optional(),
})

export const resumeThreadGoalOutput = z.union([
  object({ runId: uuid, continued: z.boolean() }),
  resumeGoalFailureOutput,
])

export const changeQueuedThreadReplyOutput = z.union([
  object({ status: z.enum(['moved', 'cancelled', 'edited', 'sent', 'tooLate', 'invalid']) }),
  object({
    error: z.enum([
      'authRequired',
      'issueNotFound',
      'runNotFound',
      'threadDeliveryUnavailable',
      'validationGeneric',
      'workspaceAccessDenied',
    ]),
    params: z.undefined().optional(),
  }),
])

export const getThreadMachineDetailOutput = object({
  state: z.enum(['starting', 'running', 'paused', 'ended', 'error']),
  spec: object({
    sandboxId: z.string().nullable(),
    snapshotId: z.string(),
    filesystemSnapshotId: z.string().nullable(),
    deviceId: uuid.nullable(),
    repoId: uuid.nullable(),
    targetId: uuid.nullable(),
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
    name: z.string().min(1),
    baseBranch: z.string().nullable(),
    remoteUrl: z.string().nullable(),
  }).nullable(),
  worktreePath: z.string().nullable(),
}).nullable()

export const pauseOrResumeThreadMachineOutput = object({
  runId: uuid,
  state: z.enum(['starting', 'running', 'paused', 'restore', 'ended', 'error']),
})

export const setThreadMachineKeepAwakeOutput = z.boolean()

const threadPullRefOutput = object({
  runId: uuid,
  issueId: uuid.nullable(),
  repo: z.string().min(1),
  number: z.number().int().positive(),
  url: z.url(),
  title: z.string().nullable(),
  state: z.enum(['open', 'draft', 'merged', 'closed']),
  headSha: z.string().nullable(),
  autoMerge: z.boolean(),
  mergeIntentState: z.enum(['armed', 'cancelled', 'merged', 'failed']).nullable(),
})

export const listThreadPullsOutput = z.array(threadPullRefOutput).nullable()

const threadPullMergeResultOutput = object({
  repo: z.string().min(1),
  number: z.number().int().positive(),
  outcome: z.enum(['merged', 'armed', 'refused', 'failed']),
  code: z.string().nullable(),
})

export const setThreadPullMergeWhenReadyOutput = object({
  state: z.enum(['armed', 'cancelled']).nullable(),
  outcome: threadPullMergeResultOutput.nullable(),
}).nullable()

export const syncThreadPullMergesOutput = z.array(threadPullMergeResultOutput).nullable()

export const getThreadGitStatusOutput = z.union([gitStatus, gitFrozen]).nullable()

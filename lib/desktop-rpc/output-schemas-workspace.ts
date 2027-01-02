import { z } from 'zod'
import { BOT_DEFAULT_AGENTS, BOT_INSTRUCTIONS_MAX, botRunsOnSchema } from '@/lib/bot-settings'
import { MODEL_ROUTING_EFFORTS } from '@/lib/model-routing'
import { ENVIRONMENT_REPOSITORY_CLONES, ENVIRONMENT_SCOPES } from '@/lib/project-resources/contracts'
import { isReservedEnvName, SECRET_NAME } from '@/lib/secrets/format'
import { taskDestinationSchema } from '@/lib/task-destination'
import { E2B_MACHINE_SIZES } from '@/lib/cloud-computer/e2b-template-pricing'
import { cloudTemplateKindSchema } from '@/lib/cloud-template-models'
import { count, isoDateTime, machineSize, object, secretDeliveryOutput, uuid } from './output-schemas-primitives'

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

export const desktopSession = object({
  user: object({
    id: z.string().min(1).max(200),
    name: z.string().max(320),
    email: z.string().max(320),
    image: z.string().max(2048).nullable(),
    emailVerified: z.boolean(),
  }),
  session: object({ id: z.string().min(1).max(200) }),
})

export const desktopBootstrap = desktopSession.extend({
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

const projectPropertiesOutput = object({
  color: z.enum(['green', 'purple', 'yellow', 'gray']),
  health: z.enum(['none', 'onTrack', 'atRisk', 'offTrack']).optional(),
  members: z.array(actorId),
  labels: z.array(z.string().min(1).max(50)).max(20),
  dependencyIds: z.array(uuid).max(50),
  milestones: z.array(object({ id: uuid, name: z.string().min(1).max(200), targetDate: dateOnly, completed: z.boolean() })).max(50),
})
export const workspaceProject = object({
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
export const workspaceSwitchResult = z.union([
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
export const projectResourcesOutput = object({
  policy: object({
    mode: z.enum(['inherit', 'restricted']),
    repositoryKeys: z.array(environmentRepositoryKeyOutput).max(500),
    revision: z.number().int().nonnegative(),
  }),
  environments: z.array(environmentRow),
  repositories: z.array(projectRepositoryBinding).max(100),
  environmentBindings: z.array(object({ environmentId: uuid, isDefault: z.boolean() })).max(100),
})
const environmentView = environmentRow.omit({ workspaceId: true, archivedAt: true, defaultMachineSize: true, instructions: true }).extend({
  configuration: environmentConfigurationOutput,
  instructions: z.string().refine(value => [...value].length <= 2000),
  archived: z.boolean(),
  defaultMachineSize: machineSize.nullable(),
  canEdit: z.boolean(),
  canShare: z.boolean(),
  canUnshare: z.boolean(),
})
export const environmentsOutput = object({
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

const botReadError = z.enum(['authRequired', 'botNotFound', 'generic', 'validationGeneric', 'workspaceAccessDenied'])
const botAliasOutput = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
export const botInstructionsOutput = z.union([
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
export const botSettingsOutput = z.union([
  object({
    alias: botAliasOutput.nullable(),
    environmentId: uuid.nullable(),
    crewTarget: taskDestinationSchema.nullable(),
    defaultAgent: z.enum(BOT_DEFAULT_AGENTS).nullable(),
    defaultProfileId: uuid.nullable(),
    defaultPlannerId: uuid.nullable(),
    defaultReviewerId: uuid.nullable(),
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
export const listTaskEnvironmentsOutput = z.union([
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
export const environmentSnapshotOutput = z.union([
  object({
    enabled: z.boolean(),
    snapshot: environmentSnapshotViewOutput.nullable(),
  }).refine(value => value.enabled || value.snapshot === null),
  object({
    error: z.enum(['authRequired', 'projectEnvironmentUnavailable', 'validationGeneric', 'workspaceAccessDenied']),
    params: z.undefined().optional(),
  }),
])

export const readBatchItem = z.union([
  object({ ok: z.literal(true), result: z.unknown() }),
  object({ ok: z.literal(false), status: z.number().int().min(400).max(599), error: object({ code: z.string().min(1).max(200) }) }),
])

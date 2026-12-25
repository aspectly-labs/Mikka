import { z } from 'zod'
import { TOOLKIT_SLUG } from '@/lib/composio-accounts'
import { archiveIdleDays } from '@/lib/conversation-directory-input'
import { SEND_KEYS } from '@/lib/send-key'
import { THREAD_TITLE_TRIGGERS, type ThreadTitleTriggers } from '@/lib/thread-title'
import { API_SCOPES, PAT_NAME_MAX } from '@/lib/tokens/format'
import { isoDateTime, object, secretDeliveryOutput, uuid } from './output-schemas-primitives'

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

export const passwordStatusOutput = z.union([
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
export const listSessionsOutput = z.union([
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
export const listPasskeysOutput = z.union([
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
export const listAccessTokensOutput = z.union([
  z.array(personalAccessTokenOutput),
  workspaceReadFailureOutput,
])
export const preferencesOutput = object({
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

export const sharePolicyOutput = z.union([
  object({ allowed: z.boolean(), canEdit: z.boolean() }),
  workspaceReadFailureOutput,
])
export const creditShareOutput = z.union([
  object({ mine: z.boolean(), canShare: z.boolean(), sharers: z.array(z.string()), admin: z.boolean() }),
  workspaceReadFailureOutput,
])
export const paymentDesignationOutput = z.union([
  object({
    mine: z.boolean(),
    payerName: z.string().nullable(),
    graceUntil: isoDateTime.nullable(),
    canDesignate: z.boolean(),
    admin: z.boolean(),
  }),
  workspaceReadFailureOutput,
])
export const cardVerificationStatusOutput = z.union([
  object({
    status: z.enum(['unavailable', 'unverified', 'pending', 'verified']),
    last4: z.string().regex(/^\d{4}$/).nullable(),
    allowance: z.enum(['granted', 'claimed_elsewhere']).nullable(),
    remainingAllowanceMicroUsd: z.number().nonnegative(),
    remainingAllowancePoints: z.number().nonnegative(),
  }),
  workspaceReadFailureOutput,
])
export const appPolicyOutput = z.union([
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
export const threadTitleSettingsOutput = z.union([
  object({
    workspace: object({ instructions: z.string(), triggers: threadTitleTriggersOutput }),
    mine: object({ instructions: z.string(), triggers: threadTitleTriggersOutput.nullable() }),
    admin: z.boolean(),
  }),
  workspaceReadFailureOutput,
])
export const issuePrefixStateOutput = object({
  prefix: z.string().min(1).max(20),
  saved: z.string().min(1).max(20).nullable(),
  suggested: z.string().min(1).max(20),
  teamKeys: z.array(z.string().min(1).max(20)),
})

export const e2bKeyCapabilityOutput = z.union([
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
export const listWorkspaceSecretsOutput = z.union([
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
export const listUserSecretsOutput = z.union([
  object({ secrets: z.array(userSecretViewOutput) }),
  secretsReadFailureOutput,
])
export const codeReviewRepositoriesOutput = z.union([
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
export const telegramIntegrationStatusOutput = object({
  configured: z.boolean(),
  botUsername: z.string().min(1).nullable(),
  connected: z.boolean(),
  telegramUserName: z.string().nullable(),
  linkedAt: isoDateTime.nullable(),
})
export const workspaceGeneralOutput = z.union([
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
export const timeZoneSettingOutput = z.union([
  object({
    timeZone: z.string().min(1).max(64).nullable(),
    source: z.enum(['auto', 'manual']),
    detected: z.string().min(1).max(64).nullable(),
  }),
  object({
    error: z.enum(['authRequired', 'timeZoneInvalid', 'generic']),
    params: z.undefined().optional(),
  }),
])

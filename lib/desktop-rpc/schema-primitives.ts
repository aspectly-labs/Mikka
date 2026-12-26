import { z } from 'zod'
import { snapshotInput } from '@/lib/project-resources/environment-snapshot-contract'
import { candidatesSchema } from '@/lib/platform/desktop-notification-input'
import { settingsPatchInput, settingsResetInput } from '@/lib/settings/registry'
import { reviewRepositoryInput, reviewRepositoryKey } from '@/lib/code-review/settings-contract'
import { deviceConcurrencyInput } from '@/lib/settings/device-input'
import { AVATAR_MAX_BYTES, isAvatarContentType } from '../account/avatar-file'
import { deletePasskeyInputSchema, renamePasskeyInputSchema } from '@/lib/account/passkeys-contract'
import { threadModelChoice } from '@/lib/thread-model-choice'
import { archiveIdleDays, conversationTargetInput, directoryInput } from '@/lib/conversation-directory-input'
import {
  projectPullAuthorInput, listProjectSetupVersionsInput, rollbackProjectSetupInput, saveEnvironmentInput,
  environmentShareInput, taskEnvironmentInput, taskEnvironmentsInput, saveEnvironmentInstructionsInput,
  listDependencyRepositoriesInput, replaceDependencyRepositoriesInput, workspaceRepositoryPolicyInput,
} from '@/lib/project-resources/contracts'
import { createOnlyCommand, dispatchReceiptInput } from '@/lib/task-create-command'
import { taskListPageInput } from '@/lib/task-list-page'
import { taskPresentationsInput } from '@/lib/task-presentation-input'
import { MAX_TURN_REFS } from '@/lib/turn-usage-limits'
import { MAX_TURN_REF_LENGTH } from '@/lib/usage-turn-ref'
import { structuredMentionsSchema } from '@mikka/protocol/slash-commands'
import { codexGoalRequestSchema } from '@mikka/protocol/run'
import { threadHistoryInput, threadHistoryPosition } from '@/lib/thread-history'
import { assigneeSchema, delegateSchema, blockFlagSchema, labelSchema, pullRequestSchema } from '@/lib/issue-metadata'
import { ISSUE_STATUS_CODES, ISSUE_PRIORITY_CODES } from '@/lib/issue-meta'
import { createIssueStateInput, deleteIssueStateInput, reorderIssueStatesInput, setDefaultIssueStateInput, updateIssueStateInput } from '@/lib/issue-states'
import { taskDestinationSchema } from '@/lib/task-destination'
import { BOT_DEFAULT_AGENTS, botRunsOnSchema } from '@/lib/bot-settings'
import { MODEL_ROUTING_EFFORTS, MODEL_SERVICE_TIERS } from '@/lib/model-routing'
import { chatModelOptionsSchema } from '@/lib/model-picker-options'
import { API_KEY_PRESETS, API_KEY_PROTOCOLS, customHeadersSchema } from '@/lib/model-api-key-providers'
import { gatewayFeaturesSchema } from '@/lib/model-gateway/features'
import { setAppPolicyInput } from '@/lib/app-policy/apps'
import { POINTS_PURCHASE_AMOUNTS } from '@/lib/billing/hosted-usage'
import { autoRechargeInputSchema } from '@/lib/billing/auto-recharge-schema'
import { overageInputSchema } from '@/lib/billing/overage-schema'
import {
  deleteDeviceRepositoryInput,
  patchDeviceRepositoryInput,
  updateDevicePolicyInput,
  upsertDeviceRepositoryInput,
} from '@/lib/settings/device-policy-contract'
import { MAX_READ_BATCH, READ_BATCH_ACTIONS, type ReadBatchCall } from './read-batch-contract'
import { USER_FACT_KINDS } from '@/lib/profile/kinds'
import { definitionSchema as scheduleDefinition, webhookBatchListInput, webhookBatchInput } from '@/lib/schedules/contract'
import { DEVICE_DESCRIPTION_MAX, DEVICE_NAME_MAX } from '@/lib/device-name'
import { savedViewScopes, saveViewInput } from '@/lib/saved-views'
import { THREAD_COST_GROUPINGS } from '@/lib/thread-cost-grouping'
import { updateWorkspaceInput } from '@/lib/workspace-admin/general-input'
import { editTaskCommentInput, setTaskCommentReactionInput, taskCommentRefSchema } from '@/lib/task-comments/contract'

const uuid = z.uuid()
const id = z.string().min(1).max(200)
const text = (max: number) => z.string().max(max)
const bool = z.boolean()
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const workspace = uuid.optional()
const bot = uuid.nullable()
const version = z.string().regex(/^[0-9a-f]{32}$/)
const tuple = (...items: z.ZodType[]): z.ZodType => items.length ? z.tuple(items as [z.ZodType, ...z.ZodType[]]) : z.tuple([])
const object = z.strictObject
const threadGoalActionTarget = object({ issueId: uuid.nullable(), runId: uuid, goalId: uuid, expectedOwnerId: text(256).min(1), expectedWorkspaceId: uuid })
const oneId = tuple(uuid)
const none = tuple()
const inWorkspace = tuple(workspace)

/** Bot Profile's settings (lib/bot-settings.ts); the server checks each again. */
const botSettingFields = {
  alias: text(64).nullable().optional(),
  environmentId: uuid.nullable().optional(),
  crewTarget: taskDestinationSchema.nullable().optional(),
  defaultAgent: z.enum(BOT_DEFAULT_AGENTS).nullable().optional(),
  defaultProfileId: uuid.nullable().optional(),
  runsOn: botRunsOnSchema.nullable().optional(),
  instructions: text(8000).transform(value => value.trim()).refine(value => [...value].length <= 2000).optional(),
}
const memoryScope = z.discriminatedUnion('kind', [
  object({ kind: z.literal('global'), ids: z.tuple([]) }),
  object({ kind: z.literal('workspaces'), ids: z.array(uuid).min(1).max(50) }),
  object({ kind: z.literal('projects'), ids: z.array(uuid).min(1).max(50) }),
])
const secret = text(65_536)
const scope = z.discriminatedUnion('type', [object({ type: z.literal('workspace') }), object({ type: z.literal('repository'), repository: text(2048).min(1) })])
const secretBase = { name: text(200).min(1), kind: z.enum(['secret', 'env']), value: secret, note: text(2000).optional() }
const importBase = { text: text(2 * 1024 * 1024), masked: bool, onConflict: z.enum(['replace', 'skip']) }
const json: z.ZodType = z.lazy(() => z.union([z.null(), z.string(), z.boolean(), z.number().finite(), z.array(json), z.record(z.string(), json)]))
const document = z.object({ type: z.literal('doc'), content: z.array(json).optional(), attrs: z.record(z.string(), json).optional() }).strict()
  .refine(value => JSON.stringify(value).length <= 250_000)
const metadata = object({
  assignee: assigneeSchema.pick({ kind: true, id: true }).strict().nullable().optional(),
  delegate: delegateSchema.pick({ kind: true, id: true }).strict().nullable().optional(),
  project: text(100).trim().min(1).nullable().optional(),
  labels: z.array(labelSchema.strict()).max(12).optional(),
  labelIds: z.array(uuid).max(12).optional(),
  pullRequests: z.array(pullRequestSchema.strict()).max(10).optional(),
  dueDate: z.iso.date().nullable().optional(),
  estimate: z.number().int().min(0).max(100).nullable().optional(),
  block: blockFlagSchema.strict().nullable().optional(),
})
const harness = z.enum(['claude_code', 'codex'])
const orderChange = z.discriminatedUnion('kind', [
  object({ kind: z.literal('add'), entries: z.array(object({ harness, model: text(128).trim().min(1), source: z.discriminatedUnion('kind', [object({ kind: z.literal('subscription'), connectionId: uuid }), object({ kind: z.literal('api_key'), keyId: uuid })]) })).min(1).max(400), at: count.optional() }),
  object({ kind: z.literal('remove'), id }),
  object({ kind: z.literal('reorder'), ids: z.array(id).max(400) }),
  object({ kind: z.literal('location'), location: z.enum(['cloud', 'local']) }),
  object({ kind: z.literal('autoRouting'), enabled: bool }),
  object({ kind: z.literal('preferred'), harness }),
  object({ kind: z.literal('harness'), id, harness }),
  object({ kind: z.literal('effort'), effort: z.enum(MODEL_ROUTING_EFFORTS) }),
  object({ kind: z.literal('serviceTier'), serviceTier: z.enum(MODEL_SERVICE_TIERS) }),
])
const apiKey = z.discriminatedUnion('provider', [
  object({ provider: z.enum(API_KEY_PRESETS), apiKey: text(512).trim().min(8), name: text(60).trim().optional(), replaceId: uuid.optional() }),
  object({ provider: z.literal('custom'), name: text(60).trim().min(1), baseUrl: text(500).trim().min(1), protocol: z.enum(API_KEY_PROTOCOLS), apiKey: text(512).trim().min(8), models: z.array(text(128).trim().min(1)).max(200).optional(), customHeaders: customHeadersSchema.optional(), replaceId: uuid.optional() }),
])
const testApiKeyInput = z.discriminatedUnion('provider', [
  object({ provider: z.enum(API_KEY_PRESETS), apiKey: text(512).trim().min(1), name: text(60).trim().optional(), replaceId: uuid.optional() }),
  object({ provider: z.literal('custom'), name: text(60).trim().optional(), baseUrl: text(500).trim().min(1), protocol: z.enum(API_KEY_PROTOCOLS), apiKey: text(512).trim().min(1), models: z.array(text(128).trim().min(1)).max(200).optional(), customHeaders: customHeadersSchema.optional(), replaceId: uuid.optional() }),
])
const detectProtocolInput = object({
  baseUrl: text(500).trim().min(1),
  apiKey: text(512).trim().min(1),
  customHeaders: customHeadersSchema.optional(),
})
const updateApiKeyInput = object({
  name: text(60).trim().nullable().optional(),
  apiKey: text(512).trim().min(8).optional(),
  baseUrl: text(500).trim().min(1).optional(),
  protocol: z.enum(API_KEY_PROTOCOLS).optional(),
  models: z.array(text(128).trim().min(1)).max(200).optional(),
  customHeaders: customHeadersSchema.nullable().optional(),
})
const preferences = object({
  archiveIdleAfterDays: z.literal(archiveIdleDays).optional(),
  proactive: bool, pushDecide: bool, pushReview: bool, pushFinished: bool, pushBriefing: bool,
  organizationInvitationEmails: bool, pushWhen: z.enum(['always', 'away']), memoryEnabled: bool, sendKey: z.enum(['enter', 'modEnter']),
  personalInstructions: text(8000).transform(value => value.trim()).refine(value => [...value].length <= 2000), dailySuggestions: bool,
}).partial()
const listPositions = (limit: number) => z.array(object({ id: uuid, version })).max(limit)
  .refine(rows => new Set(rows.map(row => row.id)).size === rows.length)
const coordinatorRead = tuple(bot.optional(), version.optional(), object({
  after: count,
  cursor: count,
  prefix: version,
  restoreToolMetadata: z.literal(true).optional(),
  sourceIds: z.array(uuid).max(400).optional(),
  artifactIds: z.array(uuid).max(400).optional(),
}).optional())
const slug = text(64).min(3).regex(/^[a-z0-9]([a-z0-9-]{1,62}[a-z0-9])$/)
const avatar = z.instanceof(FormData).superRefine((form, context) => {
  const entries = [...form.entries()]
  const file = entries[0]?.[1]
  if (entries.length !== 1 || entries[0]?.[0] !== 'avatar' || !(file instanceof Blob)
    || file.size > AVATAR_MAX_BYTES || !isAvatarContentType(file.type)) context.addIssue({ code: 'custom' })
})

const createThreadReplyVersionInput = tuple(object({
  issueId: uuid.nullable(),
  runId: uuid,
  change: z.discriminatedUnion('operation', [
    object({ operation: z.literal('edit'), anchorRunId: uuid, anchorKey: uuid, requestId: uuid, text: text(10_000).min(1), expectedCodexPlan: z.boolean().optional() }),
    object({ operation: z.literal('rerun'), anchorRunId: uuid, anchorKey: text(320).min(1), requestId: uuid, expectedCodexPlan: z.boolean().optional() }),
  ]),
}))
const createBotInput = tuple(object({
  name: text(200).trim().min(1), color: text(50).min(1).optional(), shape: text(50).min(1), model: text(1000).nullish(), repository: text(2048).nullish(), ...botSettingFields,
  visibility: z.enum(['shared', 'private']).optional(), subscribers: z.array(id).max(200).optional(),
}), workspace)
const reviseCoordinatorTurnInput = tuple(bot, z.discriminatedUnion('operation', [
  object({ operation: z.literal('edit'), position: positive, requestId: uuid, text: text(10_000).min(1) }),
  object({ operation: z.literal('regenerate'), position: positive, requestId: uuid }),
]))
const findThreadReferencesInput = z.union([
  tuple(uuid, text(120)),
  tuple(uuid, text(120), z.enum(['task', 'thread', 'pr', 'bot', 'device', 'subagent', 'plugin']).optional()),
  tuple(uuid, text(120), z.enum(['task', 'thread', 'pr', 'bot', 'device', 'subagent', 'plugin']).optional(), uuid.optional()),
])

export function createReadBatchSchema(getSchemas: () => Record<string, z.ZodType>): z.ZodType {
  return tuple(z.array(object({ action: z.enum(READ_BATCH_ACTIONS), args: z.array(z.unknown()) }))
    .min(1).max(MAX_READ_BATCH)).superRefine((value, context) => {
    const [calls] = value as [ReadBatchCall[]]
    const schemas = getSchemas()
    for (const [index, call] of calls.entries()) {
      if (!schemas[call.action].safeParse(call.args).success) {
        context.addIssue({ code: 'custom', path: [0, index, 'args'], message: 'desktop_rpc_request_invalid' })
      }
    }
  })
}

const threadReplyFields = {
  expectedOwnerId: text(256).optional(), expectedWorkspaceId: uuid.optional(), expectedCodexPlan: bool.optional(),
  text: text(10_000).min(1), requestId: uuid.optional(), retryOriginalSession: z.literal(true).optional(),
  questionWakeGeneration: uuid.optional(), modelChoice: threadModelChoice.optional(), delivery: z.enum(['queue','steer','interrupt']).optional(),
  references: z.array(object({ type: z.enum(['file','task','pr','thread','bot']), id: text(2048).min(1), offset: z.number().int().min(0).optional() })).max(20).optional(),
  mentions: structuredMentionsSchema.optional(), sendAsText: bool.optional(), goal: codexGoalRequestSchema.optional(),
}

export const rpcSchemaHelpers = {
  threadReplyFields,
  timeZone: tuple(z.string().trim().min(1).max(64)),
  uuid, id, text, bool, positive, count, workspace, bot, version, tuple, object,
  threadGoalActionTarget, oneId, none, inWorkspace, botSettingFields, memoryScope,
  secret, scope, secretBase, importBase, document, metadata, orderChange, apiKey,
  testApiKeyInput, detectProtocolInput, updateApiKeyInput, preferences, listPositions,
  coordinatorRead, slug, avatar, createThreadReplyVersionInput, createBotInput,
  reviseCoordinatorTurnInput, findThreadReferencesInput,
  snapshotInput, candidatesSchema, settingsPatchInput, settingsResetInput,
  reviewRepositoryInput, reviewRepositoryKey, deviceConcurrencyInput,
  deletePasskeyInputSchema, renamePasskeyInputSchema, threadModelChoice,
  conversationTargetInput, directoryInput, projectPullAuthorInput,
  listProjectSetupVersionsInput, rollbackProjectSetupInput, saveEnvironmentInput,
  environmentShareInput, taskEnvironmentInput, taskEnvironmentsInput,
  saveEnvironmentInstructionsInput, listDependencyRepositoriesInput,
  replaceDependencyRepositoriesInput, workspaceRepositoryPolicyInput,
  createOnlyCommand, dispatchReceiptInput, taskListPageInput, taskPresentationsInput,
  MAX_TURN_REFS, MAX_TURN_REF_LENGTH, structuredMentionsSchema, codexGoalRequestSchema,
  threadHistoryInput, threadHistoryPosition, blockFlagSchema, ISSUE_STATUS_CODES,
  ISSUE_PRIORITY_CODES, createIssueStateInput, deleteIssueStateInput,
  reorderIssueStatesInput, setDefaultIssueStateInput, updateIssueStateInput,
  MODEL_ROUTING_EFFORTS, chatModelOptionsSchema, gatewayFeaturesSchema,
  setAppPolicyInput, POINTS_PURCHASE_AMOUNTS, autoRechargeInputSchema, overageInputSchema,
  deleteDeviceRepositoryInput, patchDeviceRepositoryInput, updateDevicePolicyInput,
  upsertDeviceRepositoryInput, USER_FACT_KINDS, scheduleDefinition, webhookBatchListInput,
  webhookBatchInput, DEVICE_DESCRIPTION_MAX, DEVICE_NAME_MAX, savedViewScopes,
  saveViewInput, THREAD_COST_GROUPINGS, updateWorkspaceInput, editTaskCommentInput,
  setTaskCommentReactionInput, taskCommentRefSchema,
}

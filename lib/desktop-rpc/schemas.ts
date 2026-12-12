import { snapshotInput } from '@/lib/project-resources/environment-snapshot-contract'
import { candidatesSchema } from '@/lib/platform/desktop-notification-input'
import { settingsPatchInput, settingsResetInput } from '@/lib/settings/registry'
import { reviewRepositoryInput, reviewRepositoryKey } from '@/lib/code-review/settings-contract'
import { artifactSaveVersionInput, artifactShareInput } from '@/lib/artifacts/share-input'
import { deviceConcurrencyInput } from '@/lib/settings/device-input'
import { AVATAR_MAX_BYTES, isAvatarContentType } from '../account/avatar-file'
import { deletePasskeyInputSchema, renamePasskeyInputSchema } from '@/lib/account/passkeys-contract'
import { threadModelChoice } from '@/lib/thread-model-choice'
import { threadPullMergeInput } from '@/lib/pull-directory'
import { archiveIdleDays, conversationTargetInput, directoryInput } from '@/lib/conversation-directory-input'
import { projectPullAuthorInput, listProjectSetupVersionsInput, rollbackProjectSetupInput, saveEnvironmentInput, environmentShareInput, taskEnvironmentInput, taskEnvironmentsInput, saveEnvironmentInstructionsInput, listDependencyRepositoriesInput, replaceDependencyRepositoriesInput, projectDefaultEnvironmentInput, projectResourcesInput, workspaceRepositoryPolicyInput } from '@/lib/project-resources/contracts'
import { createOnlyCommand, dispatchReceiptInput } from '@/lib/task-create-command'
import { startThreadInput } from '@/lib/threads/standalone-input'
import { taskListPageInput } from '@/lib/task-list-page'
import { taskPresentationsInput } from '@/lib/task-presentation-input'
import { MAX_TURN_REFS } from '@/lib/turn-usage-limits'
import { MAX_TURN_REF_LENGTH } from '@/lib/usage-turn-ref'
import { z } from 'zod'
import { structuredMentionsSchema } from '@mikka/protocol/slash-commands'
import { codexGoalRequestSchema } from '@mikka/protocol/run'
import { threadHistoryInput, threadHistoryPosition } from '@/lib/thread-history'
import { projectInput, projectPatch } from '@/lib/project-input'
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
const botSettingFields = { alias: text(64).nullable().optional(), environmentId: uuid.nullable().optional(), crewTarget: taskDestinationSchema.nullable().optional(),
  defaultAgent: z.enum(BOT_DEFAULT_AGENTS).nullable().optional(), defaultProfileId: uuid.nullable().optional(), runsOn: botRunsOnSchema.nullable().optional(),
  instructions: text(8000).transform(value => value.trim()).refine(value => [...value].length <= 2000).optional() }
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
  project: text(100).trim().min(1).nullable().optional(), labels: z.array(labelSchema.strict()).max(12).optional(),
  labelIds: z.array(uuid).max(12).optional(),
  pullRequests: z.array(pullRequestSchema.strict()).max(10).optional(), dueDate: z.iso.date().nullable().optional(),
  estimate: z.number().int().min(0).max(100).nullable().optional(),
  block: blockFlagSchema.strict().nullable().optional(),
})
const harness = z.enum(['claude_code', 'codex'])
const orderChange = z.discriminatedUnion('kind', [
  object({ kind: z.literal('add'), entries: z.array(object({ harness, model: text(128).trim().min(1), source: z.discriminatedUnion('kind', [object({ kind: z.literal('subscription'), connectionId: uuid }), object({ kind: z.literal('api_key'), keyId: uuid })]) })).min(1).max(400), at: count.optional() }),
  object({ kind: z.literal('remove'), id }), object({ kind: z.literal('reorder'), ids: z.array(id).max(400) }),
  object({ kind: z.literal('location'), location: z.enum(['cloud', 'local']) }), object({ kind: z.literal('autoRouting'), enabled: bool }),
  object({ kind: z.literal('preferred'), harness }), object({ kind: z.literal('harness'), id, harness }),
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
const coordinatorRead = tuple(bot.optional(), version.optional(), object({ after: count, cursor: count, prefix: version,
  restoreToolMetadata: z.literal(true).optional(), sourceIds: z.array(uuid).max(400).optional(), artifactIds: z.array(uuid).max(400).optional(),
}).optional())
const slug = text(64).min(3).regex(/^[a-z0-9]([a-z0-9-]{1,62}[a-z0-9])$/)
const avatar = z.instanceof(FormData).superRefine((form, context) => {
  const entries = [...form.entries()]
  const file = entries[0]?.[1]
  if (entries.length !== 1 || entries[0]?.[0] !== 'avatar' || !(file instanceof Blob)
    || file.size > AVATAR_MAX_BYTES || !isAvatarContentType(file.type)) context.addIssue({ code: 'custom' })
})
const readBatch: z.ZodType = tuple(z.array(object({ action: z.enum(READ_BATCH_ACTIONS), args: z.array(z.unknown()) }))
  .min(1).max(MAX_READ_BATCH)).superRefine((value, context) => {
  const [calls] = value as [ReadBatchCall[]]
  for (const [index, call] of calls.entries()) {
    if (!desktopActionSchemas[call.action].safeParse(call.args).success) {
      context.addIssue({ code: 'custom', path: [0, index, 'args'], message: 'desktop_rpc_request_invalid' })
    }
  }
})

/** Explicit transport whitelist. Optional parameters and array lengths are
 * checked here before the original action performs its ownership checks. */
const threadReplyFields = {
  expectedOwnerId: text(256).optional(), expectedWorkspaceId: uuid.optional(), expectedCodexPlan: bool.optional(),
  text: text(10_000).min(1), requestId: uuid.optional(), retryOriginalSession: z.literal(true).optional(),
  questionWakeGeneration: uuid.optional(), modelChoice: threadModelChoice.optional(),
  delivery: z.enum(['queue','steer','interrupt']).optional(),
  references: z.array(object({
    type: z.enum(['file','task','pr','thread','bot']), id: text(2048).min(1), offset: z.number().int().min(0).optional(),
  })).max(20).optional(),
  mentions: structuredMentionsSchema.optional(), sendAsText: bool.optional(), goal: codexGoalRequestSchema.optional(),
}

export const desktopActionSchemas = {
  'desktop.readBatch': readBatch,
  'task-domain.getTaskPresentation': oneId,
  'task-domain.getTaskPresentations': tuple(taskPresentationsInput),
  'teams.getTeamLifecycleImpact': oneId,
  'teams.getTeamLifecycleAudit': tuple(uuid, uuid),
  'teams.archiveTeam': oneId,
  'teams.restoreTeam': oneId,
  'teams.removeTeamGrouping': tuple(uuid, text(120)),
  'project-resources.listProjectSetupVersions': tuple(listProjectSetupVersionsInput),
  'project-resources.rollbackProjectSetup': tuple(rollbackProjectSetupInput),
  'project-resources.listProjectResources': tuple(uuid, uuid.optional()),
  'environments.listEnvironments': z.union([none, tuple(uuid)]),
  'environments.setTaskEnvironment': tuple(taskEnvironmentInput),
  'environments.getSnapshot': tuple(snapshotInput),
  'environments.buildSnapshot': tuple(snapshotInput),
  'environments.listTaskEnvironments': tuple(taskEnvironmentsInput),
  'project-resources.setProjectDefaultEnvironment': tuple(projectDefaultEnvironmentInput),
  'project-resources.saveEnvironment': tuple(saveEnvironmentInput),
  'project-resources.shareEnvironment': tuple(environmentShareInput),
  'project-resources.unshareEnvironment': tuple(environmentShareInput),
  'project-resources.searchProjectPullAuthors': tuple(projectPullAuthorInput),
  'project-resources.listDependencyRepositories': tuple(listDependencyRepositoriesInput),
  'project-resources.replaceDependencyRepositories': tuple(replaceDependencyRepositoriesInput),
  'project-resources.saveProjectResources': tuple(projectResourcesInput),
  'project-resources.saveWorkspaceRepositoryPolicy': tuple(workspaceRepositoryPolicyInput),
  'desktop.bootstrap': inWorkspace,
  'desktop.session': none,
  'desktop.accounts': none,
  'desktop.workspaceLink': tuple(slug),
  'account.updateDisplayName': tuple(text(80).trim().min(1)),
  'account.uploadAvatar': tuple(avatar),
  'account.getPasswordStatus': none,
  'account.listSessions': none,
  'account.listSharedLinks': none,
  'account.changePassword': tuple(object({ currentPassword: text(128).min(1), newPassword: text(128).min(8), revokeOtherSessions: bool.optional() })),
  'account.setPassword': tuple(object({ newPassword: text(128).min(8) })),
  'account.revokeSession': tuple(id),
  'account.revokeOtherSessions': none,
  'account.requestDataExport': none,
  'account.deleteAccount': tuple(object({ email: z.email().max(254) })),
  'passkeys.listPasskeys': none,
  'passkeys.renamePasskey': tuple(renamePasskeyInputSchema),
  'passkeys.deletePasskey': tuple(deletePasskeyInputSchema),
  'agents.listDevices': none,
  'agents.pollDevices': none,
  'agents.createDeviceToken': tuple(object({ name: text(DEVICE_NAME_MAX).trim().min(1) })),
  'agents.setDeviceEnabled': tuple(object({ deviceId: uuid, enabled: bool })),
  'agents.renameDevice': tuple(uuid, text(100).trim().min(1)),
  'agents.setDeviceDescription': tuple(uuid, z.string().trim().max(DEVICE_DESCRIPTION_MAX)),
  'agents.removeDevice': oneId,
  'agents.listAgents': none,
  'agents.pollTaskDetail': tuple(uuid, version.optional(), object({ version: version.optional(), positions: listPositions(51).optional(), paged: bool.optional() }).optional()),
  'agents.pollIssueThreads': tuple(uuid, bool.optional(), object({ version: version.optional(), positions: listPositions(51).optional() }).optional()),
  'agents.findThreadIssue': oneId,
  'agents.getIssueThread': tuple(uuid.nullable(), uuid, z.union([object({ chain: text(4000), runId: uuid.nullable(), seq: count, runs: count, count }), threadHistoryInput]).nullish()),
  'agents.getIssueThreadContext': tuple(uuid.nullable(), uuid),
  'agents.getOlderIssueThread': tuple(uuid.nullable(), uuid, threadHistoryPosition),
  'agents.getThreadChanges': tuple(uuid.nullable(), uuid),
  'agents.getThreadMachine': tuple(uuid.nullable(), uuid),
  'agents.getThreadSummary': tuple(uuid.nullable(), uuid),
  'agents.listThreadPulls': tuple(uuid.nullable(), uuid),
  'agents.listThreadUploads': tuple(uuid.nullable(), uuid),
  'agents.listThreadReviewSessions': tuple(uuid.nullable(), uuid),
  'agents.openThreadTerminal': tuple(uuid.nullable(), uuid, object({ name: text(64).optional() }).optional()),
  'agents.closeThreadTerminal': tuple(uuid.nullable(), uuid, object({ id: uuid, name: text(64).optional() })),
  'agents.openThreadBrowser': tuple(uuid.nullable(), uuid, object({ port: z.number().int().min(1).max(65535).optional() }).optional()),
  'agents.closeThreadBrowser': tuple(uuid.nullable(), uuid, object({ id: uuid })),
  'agents.getThreadUploadDownloadUrl': tuple(uuid.nullable(), uuid, uuid),
  'agents.listThreadChangedFiles': tuple(uuid.nullable(), uuid),
  'agents.getThreadMachineDetail': tuple(uuid.nullable(), uuid),
  'agents.rerunThreadMachineSetup': tuple(uuid.nullable(), uuid),
  'agents.pauseOrResumeThreadMachine': tuple(uuid.nullable(), uuid, z.enum(['pause', 'resume'])),
  'agents.setThreadMachineKeepAwake': tuple(uuid.nullable(), uuid, bool),
  'agents.moveThreadToTarget': tuple(uuid.nullable(), uuid, object({ deviceId: z.union([uuid, z.literal('cloud')]) })),
  'agents.retryAllQuotaPausedRuns': none,
  'agents.setThreadPullMergeWhenReady': tuple(uuid.nullable(), uuid, threadPullMergeInput),
  'agents.syncThreadPullMerges': tuple(uuid.nullable(), uuid),
  'agents.getThreadGitStatus': tuple(uuid.nullable(), uuid),
  'agents.getThreadGitHistory': tuple(uuid.nullable(), uuid, object({ cursor: text(256).optional(), limit: z.number().int().min(1).max(50).optional() }).optional()),
  'agents.listThreadGitCheckpoints': tuple(uuid.nullable(), uuid),
  'agents.getThreadGitTurns': tuple(uuid.nullable(), uuid),
  'agents.getThreadGitTurnDiff': tuple(uuid.nullable(), uuid, object({ turnRunId: uuid.optional(), live: bool.optional(), cursor: text(256).optional(), limit: z.number().int().min(1).max(50).optional() })),
  'agents.getThreadTurnChanges': tuple(uuid.nullable(), uuid, uuid),
  'agents.getThreadInstructions': tuple(uuid.nullable(), uuid),
  'agents.replyToThread': tuple(object({ threadId: uuid, ...threadReplyFields })),
  'agents.sendIssueThreadReply': tuple(object({ issueId: uuid.nullable(), runId: uuid, ...threadReplyFields })),
  'agents.pauseThreadGoal': tuple(threadGoalActionTarget),
  'agents.resumeThreadGoal': tuple(threadGoalActionTarget.extend({ requestId: uuid })),
  'agents.clearThreadGoal': tuple(threadGoalActionTarget),
  'agents.createThreadReplyVersion': tuple(object({issueId:uuid.nullable(),runId:uuid,change:z.discriminatedUnion('operation',[
    object({operation:z.literal('edit'),anchorRunId:uuid,anchorKey:uuid,requestId:uuid,text:text(10_000).min(1),expectedCodexPlan:z.boolean().optional()}),
    object({operation:z.literal('rerun'),anchorRunId:uuid,anchorKey:text(320).min(1),requestId:uuid,expectedCodexPlan:z.boolean().optional()})])})),
  'agents.getThreadReplyVersions': tuple(uuid.nullable(),uuid),
  'agents.changeQueuedThreadReply': tuple(object({issueId: uuid.nullable(), runId: uuid, messageId: uuid, action: z.enum(['cancel','sendNow','edit']), text: text(10_000).optional()})),
  'agents.getThreadContinuationModels': tuple(uuid, uuid),
  'agents.getThreadName': oneId,
  'agents.listSubagentRuns': oneId,
  'agents.startThread': tuple(startThreadInput),
  'agents.stopRun': oneId,
  'agents.stopThread': tuple(object({ threadId: uuid, expectedLatestRunId: uuid })),
  'agents.resumeQuotaPausedRunOnApiKey': oneId,
  'agents.retryQuotaPausedRun': oneId,
  'agents.resumeQuotaPausedRunOnCredits': tuple(uuid, text(128)),
  'agents.resumeAllQuotaPausedOnCredits': tuple(text(128)),
  'agents.sendDeviceCommand': tuple(object({ deviceId: uuid, kind: z.enum(['redetect', 'restart', 'update']) })),
  'app-policy.getAppPolicy': inWorkspace,
  'app-policy.updateAppPolicy': tuple(setAppPolicyInput, workspace),
  'artifacts.listArtifacts': none,
  'artifacts.listRunArtifacts': oneId,
  'artifacts.listTaskArtifacts': oneId,
  'artifacts.getArtifact': oneId,
  'artifacts.getArtifactText': tuple(uuid, positive),
  'artifacts.shareArtifact': artifactShareInput,
  'artifacts.stopSharingArtifact': oneId,
  // semantic-lint-allow: no-direct-tenant-sql — RPC action key literal, not SQL
  'artifacts.saveArtifactVersion': artifactSaveVersionInput,
  'audit-log.listAuditLog': tuple(object({ filter: z.enum(['all', 'security']).optional(), cursor: text(200).nullish() }).optional(), workspace),
  'billing.getBilling': inWorkspace,
  'billing.getCreditBilling': inWorkspace,
  'billing.cardVerificationStatus': inWorkspace,
  'billing.getHostedUsage': inWorkspace,
  'billing.openBillingPortal': tuple(text(2048).min(1), workspace),
  'billing.startPlanCheckout': tuple(text(2048).min(1), workspace, z.string().regex(/^price_[A-Za-z0-9_]+$/).optional()),
  'billing.startPointsPurchase': tuple(uuid, z.number().refine(amount => (POINTS_PURCHASE_AMOUNTS as readonly number[]).includes(amount))),
  'billing.startChatPointsPurchase': tuple(z.number().finite().positive(), bot),
  'billing.startCardVerification': inWorkspace,
  'billing.getBillingSettings': inWorkspace,
  'billing.saveAutoRechargePolicy': tuple(autoRechargeInputSchema, workspace),
  'billing.saveOveragePolicy': tuple(overageInputSchema, workspace),
  'devices.getPolicy': tuple(uuid, workspace),
  'devices.updatePolicy': tuple(uuid, updateDevicePolicyInput, workspace),
  'devices.listRepositories': oneId,
  'devices.upsertRepository': tuple(uuid, upsertDeviceRepositoryInput),
  'devices.patchRepository': tuple(uuid, patchDeviceRepositoryInput),
  'devices.deleteRepository': tuple(uuid, deleteDeviceRepositoryInput),
  'ops-metrics.getWorkspaceOpsMetrics': inWorkspace,
  'bots.listBots': none,
  'bots.pollBots': inWorkspace,
  'bots.createBot': tuple(object({ name: text(200).trim().min(1), color: text(50).min(1).optional(), shape: text(50).min(1), model: text(1000).nullish(), repository: text(2048).nullish(), ...botSettingFields,
    visibility: z.enum(['shared', 'private']).optional(), subscribers: z.array(id).max(200).optional() }), workspace),
  'bots.updateBot': tuple(object({ botId: uuid, name: text(200).trim().min(1).optional(), color: text(50).min(1).optional(), shape: text(50).min(1).optional(), publicRole: text(2000).optional(), ...botSettingFields }), workspace),
  'bots.getBotSettings': tuple(uuid, workspace),
  'bots.listBotEnvironments': inWorkspace,
  'bots.setBotEffort': tuple(uuid, z.enum(MODEL_ROUTING_EFFORTS).nullable(), workspace),
  'bots.getBotAccess': tuple(uuid, workspace),
  'bots.setBotAccess': tuple(uuid, object({ visibility: z.enum(['shared', 'private']).optional(), subscribers: z.array(id).max(200).optional() }), workspace),
  'bots.followBot': tuple(uuid, bool, workspace),
  'bots.transferBot': tuple(uuid, id, workspace),
  'bots.archiveBot': tuple(uuid, bool, workspace),
  'bots.deleteBot': tuple(uuid, workspace),
  'bots.listArchivedOwnBots': inWorkspace,
  'bots.listWorkspaceBots': inWorkspace,
  'bots.getWorkspaceBotDefaults': inWorkspace,
  'automations.listAutomations': tuple(object({ cursor: text(100).optional(), deleted: z.boolean().optional(), owner: z.literal('me').optional(), trigger: z.literal('schedule').optional() }), workspace),
  'automations.getAutomation': tuple(uuid, workspace),
  'automations.flushAutomationBatch': tuple(webhookBatchInput, workspace),
  'automations.cancelAutomationBatch': tuple(webhookBatchInput, workspace),
  'automations.automationBatches': tuple(webhookBatchListInput, workspace),
  'automations.automationHistory': tuple(uuid, workspace),
  'automations.automationUsage': tuple(object({ scheduleId: uuid, days: z.number().int().min(1).max(90).optional() }), workspace),
  'automations.createAutomation': tuple(object({ requestId: uuid, definition: scheduleDefinition }), workspace),
  'automations.updateAutomation': tuple(object({ scheduleId: uuid, version: positive, definition: scheduleDefinition }), workspace),
  'automations.pauseAutomation': tuple(object({ scheduleId: uuid, version: positive }), workspace),
  'automations.takeOverAutomation': tuple(object({ scheduleId: uuid, version: positive }), workspace),
  'automations.automationWebhookKey': tuple(object({ scheduleId: uuid, version: positive }), workspace),
  'automations.duplicateAutomation': tuple(object({ scheduleId: uuid, targetWorkspaceId: uuid, requestId: uuid }), workspace),
  'automations.setAutomationRunAs': tuple(object({ scheduleId: uuid, version: positive, userId: id.nullable() }), workspace),
  'automations.automationRunAsChoices': inWorkspace,
  'automations.automationLinearLabels': tuple(uuid),
  'automations.automationLinearTeams': none,
  'automations.automationSlackChannels': inWorkspace,
  'automations.automationSlackEmojis': oneId,
  'automations.automationSlackAuthors': tuple(uuid, text(512).optional()),
  'automations.pinAutomation': tuple(object({ scheduleId: uuid, pinned: z.boolean() }), workspace),
  'automations.organizeAutomation': tuple(object({ scheduleId: uuid, folder: z.string().trim().min(1).max(60).nullable(), tags: z.array(z.string().trim().min(1).max(30)).max(10) }), workspace),
  'automations.resumeAutomation': tuple(object({ scheduleId: uuid, version: positive }), workspace),
  'automations.deleteAutomation': tuple(object({ scheduleId: uuid, version: positive }), workspace),
  'automations.restoreAutomation': tuple(object({ scheduleId: uuid, version: positive }), workspace),
  'automations.cancelAutomation': tuple(object({ scheduleId: uuid, version: positive })),
  'automations.cancelAutomationRun': tuple(object({ scheduleId: uuid, version: positive, runId: uuid }), workspace),
  'automations.runAutomationNow': tuple(object({ scheduleId: uuid, version: positive, requestId: uuid }), workspace),
  'bots.listBotsForWorkspace': oneId,
  'collaboration.exchangeDocument': tuple(object({ id: uuid, vector: text(1_400_000).regex(/^[A-Za-z0-9+/]*={0,2}$/).optional(), update: text(1_400_000).regex(/^[A-Za-z0-9+/]*={0,2}$/).optional(), seed: text(1_400_000).regex(/^[A-Za-z0-9+/]*={0,2}$/).optional(), known: version.optional(), inlineFiles: z.literal(1).optional(), restore: object({ versionId: uuid, revision: z.number().int().positive(), documentVersion: version }).optional() })),
  'collaboration.listMembers': oneId,
  'collaboration.inviteMember': tuple(uuid, z.email().max(254)),
  'collaboration.removeMember': tuple(uuid, id),
  'collaboration.setMemberRole': tuple(uuid, id, z.enum(['owner', 'member'])),
  'collaboration.setMemberSubscribed': tuple(uuid, id, bool),
  'coordinator.pollCoordinatorChat': coordinatorRead,
  'coordinator.syncCoordinatorChat': coordinatorRead,
  'coordinator.coordinatorHistory': tuple(bot, count, z.number().int().min(1).max(200).optional()),
  'coordinator.coordinatorCitationSources': tuple(z.array(uuid).min(1).max(50)),
  'coordinator.coordinatorReasoning': tuple(bot, z.array(positive).min(1).max(50)),
  'coordinator.coordinatorToolCall': tuple(bot, positive, text(200).min(1)),
  'coordinator.pollBotChatSummaries': none,
  'coordinator.welcomeCoordinator': tuple(bot.optional()),
  'coordinator.stopCoordinatorTurn': tuple(bot.optional()),
  'coordinator.retryCoordinatorTurn': tuple(bot.optional()),
  'coordinator.reviseCoordinatorTurn': tuple(bot, z.discriminatedUnion('operation', [
    object({ operation: z.literal('edit'), position: positive, requestId: uuid, text: text(10_000).min(1) }),
    object({ operation: z.literal('regenerate'), position: positive, requestId: uuid }),
  ])),
  'coordinator.coordinatorTurnVersions': tuple(bot),
  'coordinator.sendSuggestion': oneId,
  'coordinator.issueCreationAvailable': none,
  'coordinator.compactBotChat': tuple(bot.optional()),
  'coordinator.clearBotChat': tuple(bot.optional()),
  'coordinator.getBotCommands': tuple(bot.optional()),
  'desktop-notifications.chooseDesktopNotifications': tuple(candidatesSchema),
  'execution-settings.getBotModelMenu': tuple(bot, workspace),
  'execution-settings.refreshBotModelMenuAction': tuple(bot),
  'execution-settings.chooseBotModel': tuple(bot, text(1000).min(1)),
  'execution-settings.setPreferredModelRoute': tuple(bot, text(500).min(1), text(300).min(1)),
  'execution-settings.setChatModelOptions': tuple(bot, chatModelOptionsSchema),
  'execution-settings.getUsageLimits': tuple(workspace),
  'issue-metadata.getIssuePropertyOptions': oneId,
  'issue-metadata.getNewTaskOptions': oneId,
  'issue-metadata.updateIssueMetadata': tuple(object({ id: uuid, revision: positive, patch: metadata, inviteEmail: z.email().max(254).optional() })),
  'issue-operations.listIssueConnections': oneId,
  'issue-operations.updateIssueRelation': tuple(object({ id: uuid, revision: positive, targetId: uuid.nullable(), kind: z.enum(['parent', 'child', 'related', 'blockedBy', 'blocks', 'duplicate']), remove: bool.optional() })),
  'issue-operations.createLinkedIssue': tuple(object({ id: uuid, revision: positive, kind: z.enum(['child', 'duplicate']), title: text(200).optional(), includeSubissues: bool.optional() })),
  'issue-operations.toggleIssuePreference': tuple(object({ id: uuid, kind: z.enum(['favorite', 'subscribe']), enabled: z.boolean().optional() })),
  'issue-operations.getDeletedIssue': oneId,
  'issue-operations.setIssueDeleted': tuple(object({ id: uuid, revision: positive.optional(), restore: bool.optional() })),
  'issue-prefix.getIssuePrefixState': none,
  'issue-prefix.saveIssuePrefix': tuple(object({ prefix: text(20).min(1) })),
  'issue-states.getIssueStates': oneId,
  // The actions parse each input again (lib/task-comments/contract.ts); the wire only bounds its shape.
  'task-comments.getTaskCommentState': oneId,
  'task-comments.editTaskComment': tuple(editTaskCommentInput),
  'task-comments.deleteTaskComment': tuple(taskCommentRefSchema),
  'task-comments.setTaskCommentReaction': tuple(setTaskCommentReactionInput),
  'task-list.countTaskListViews': oneId,
  'task-list.listUnreadTaskIds': oneId,
  'task-list.setTaskUnread': tuple(object({ id: uuid, unread: bool })),
  'issue-states.createWorkspaceIssueState': tuple(createIssueStateInput),
  'issue-states.updateWorkspaceIssueState': tuple(updateIssueStateInput),
  'issue-states.reorderWorkspaceIssueStates': tuple(reorderIssueStatesInput),
  'issue-states.setDefaultWorkspaceIssueState': tuple(setDefaultIssueStateInput),
  'issue-states.deleteWorkspaceIssueState': tuple(deleteIssueStateInput),
  'settings.getSettings': inWorkspace,
  'settings.getWorkspaceSettings': oneId,
  'settings.patchPersonalSettings': tuple(settingsPatchInput, workspace),
  'settings.patchWorkspaceSettings': tuple(uuid, settingsPatchInput),
  'settings.resetPersonalSettings': tuple(settingsResetInput, workspace),
  'settings.resetWorkspaceSettings': tuple(uuid, settingsResetInput),
  'settings.getSettingsSchema': none,
  'settings.getInstructionPreview': tuple(object({ workspaceId: workspace, environmentId: uuid.optional(), botId: uuid.optional() }).optional()),
  'project-resources.getEnvironmentInstructions': tuple(uuid, uuid),
  'project-resources.saveEnvironmentInstructions': tuple(saveEnvironmentInstructionsInput),
  'bots.getBotInstructions': tuple(uuid, workspace),
  'bots.saveBotInstructions': tuple(object({ botId: uuid, instructions: text(8000).transform(value => value.trim()).refine(value => [...value].length <= 2000), workspaceId: workspace })),
  'review-settings.getCodeReviewRepositories': oneId,
  'review-settings.saveCodeReviewRepository': tuple(uuid, reviewRepositoryInput),
  'review-settings.deleteCodeReviewRepository': tuple(uuid, z.strictObject({ repository: reviewRepositoryKey })),
  'settings.patchDeviceConcurrency': tuple(uuid, deviceConcurrencyInput, workspace),
  'thread-title-settings.getThreadTitleSettings': inWorkspace,
  'thread-title-settings.saveThreadTitleSettings': tuple(object({ workspaceId: workspace, scope: z.enum(['workspace', 'mine']), instructions: text(1000).optional(), triggers: z.enum(['first_run_ended', 'pull_opened', 'either']).nullable().optional() })),
  'issues.listIssues': none,
  'issues.pollIssues': tuple(version.optional(), listPositions(100).optional()),
  'issues.syncIssueList': tuple(version.optional(), listPositions(100).optional()),
  'issues.countAssignedWorkspaceTasks': oneId,
  'issues.listWorkspaceIssues': oneId,
  'issues.listWorkspaceTaskPage': tuple(taskListPageInput),
  'issues.getIssue': oneId,
  'issues.pollIssue': tuple(uuid, version.optional()),
  'issues.createTaskOnly': tuple(createOnlyCommand),
  'issues.getDispatchedTaskReceipt': tuple(dispatchReceiptInput),
  'issues.saveIssue': tuple(object({ id: uuid.optional(), revision: positive.optional(), workspaceId: uuid.optional(), title: text(200).trim().min(1), content: document, status: z.enum(ISSUE_STATUS_CODES), stateId: uuid.nullable().optional(), priority: z.enum(ISSUE_PRIORITY_CODES) })),
  'issues.promoteIssueToTeam': tuple(object({ requestId: uuid, issueId: uuid, revision: positive, teamId: uuid, expectedTeamId: uuid.nullable() })),
  'issues.moveIssue': tuple(object({ id: uuid, status: z.enum(ISSUE_STATUS_CODES), stateId: uuid.optional(), revision: positive, block: blockFlagSchema.strict().optional() })),
  'issues.changeIssuePriority': tuple(object({ id: uuid, priority: z.enum(ISSUE_PRIORITY_CODES), revision: positive })),
  'issues.listIssueVersions': oneId,
  'issues.pollIssueVersionSummaries': tuple(uuid, version.optional(), listPositions(5000).optional()),
  'issues.pollIssueActivityPage': tuple(uuid, version.optional()),
  'issues.loadEarlierIssueActivity': tuple(uuid, positive, uuid),
  'issues.setIssueScope': tuple(object({ id: uuid, revision: positive, scope: z.enum(['personal', 'workspace']) })),
  'linear-sync.getLinearIntegrationState': inWorkspace,
  'linear-sync.getLinearBoardSync': inWorkspace,
  'linear-sync.startLinearOAuth': none,
  'linear-sync.listLinearTeamOptions': none,
  'linear-sync.enableLinearTeam': tuple(object({ teamId: id, workspaceId: workspace })),
  'linear-sync.disableLinearTeam': tuple(uuid, workspace),
  'linear-sync.retryLinearIssue': oneId,
  'linear-sync.retryLinearDelivery': oneId,
  'linear-sync.disconnectLinearAccount': none,
  'link-preview.getLinkPreview': tuple(z.url({ protocol: /^https?$/ }).max(2048)),
  'link-preview.getLinkPreviews': tuple(z.array(z.url({ protocol: /^https?$/ }).max(2048)).max(200)),
  'memory.getMemory': none,
  'memory.setMemory': tuple(bool),
  'memory.clearMemory': none,
  'memory.addFact': tuple(object({ requestId: uuid, kind: z.enum(USER_FACT_KINDS), subject: text(200).trim().min(1), scope: memoryScope.optional() })),
  'memory.removeFact': oneId,
  'memory.updateFact': tuple(uuid, text(200)),
  'memory.reviewFact': tuple(uuid, z.enum(['approve', 'reject'])),
  'memory.setFactScope': tuple(uuid, memoryScope),
  'memory.undoRemoveFact': oneId,
  'model-api-keys.getApiKeys': inWorkspace,
  'model-api-keys.refetchApiKeyModels': tuple(uuid, workspace),
  'model-api-keys.refreshApiKeyDaybreak': tuple(uuid, workspace),
  'model-api-keys.updateApiKeyAfterQuota': tuple(bool, workspace),
  'model-api-keys.updateApiKeyWebSearch': tuple(bool, workspace),
  'model-api-keys.createApiKey': tuple(apiKey, workspace, object({ share: bool.optional() }).optional()),
  'model-api-keys.testApiKey': tuple(testApiKeyInput, workspace),
  'model-api-keys.detectProtocol': tuple(detectProtocolInput, workspace),
  'model-api-keys.updateApiKey': tuple(uuid, updateApiKeyInput, workspace),
  'model-api-keys.deleteApiKey': tuple(uuid, workspace),
  'model-api-keys.updateApiKeyShare': tuple(object({ id: uuid, shared: bool }), workspace),
  'model-api-keys.updateApiKeyFeatures': tuple(uuid, gatewayFeaturesSchema, workspace),
  'enabled-models.getEnabledModels': tuple(uuid),
  'enabled-models.setModelEnabled': tuple(uuid, z.union([uuid, z.literal('hosted')]), text(128).min(1), bool),
  'enabled-models.setAllModelsEnabled': tuple(uuid, z.union([uuid, z.literal('hosted')]), bool),
  'enabled-models.setAutoEnable': tuple(uuid, uuid, bool),
  'enabled-models.markModelsSeen': tuple(uuid, z.union([uuid, z.literal('hosted')])),
  'model-order.getModelOrder': inWorkspace,
  'model-order.checkModelOrderQuota': tuple(uuid, workspace),
  'model-order.refreshSubscriptionModels': tuple(uuid, workspace),
  'model-order.changeModelOrder': tuple(orderChange, workspace),
  'onboarding.completeOnboarding': none,
  'onboarding.resetOnboarding': none,
  'onboarding.onboardingStart': inWorkspace,
  'onboarding.saveOnboardingStep': tuple(object({ step: z.number().int().min(0).max(5), status: z.record(z.string().regex(/^[0-5]$/), z.enum(['done', 'skipped'])) })),
  'onboarding.setupChecklist': tuple(uuid),
  'onboarding.dismissSetupChecklist': tuple(uuid),
  'onboarding.restoreSetupChecklist': tuple(uuid),
  'pending-actions.decidePendingAction': tuple(uuid, bool),
  'personal-policy.getSharePolicy': inWorkspace,
  'personal-policy.updateSharePolicy': tuple(bool, workspace),
  'personal-policy.getCreditShare': inWorkspace,
  'personal-policy.updateCreditShare': tuple(bool, workspace),
  'personal-policy.getPaymentDesignation': inWorkspace,
  'personal-policy.updatePaymentDesignation': tuple(bool, workspace),
  'preferences.getPreferences': none,
  'preferences.getTimeZoneSetting': none,
  'preferences.reportTimeZone': tuple(text(64)),
  'preferences.setTimeZone': tuple(text(64)),
  'preferences.updatePreferences': tuple(preferences),
  'projects.listProjects': tuple(),
  'projects.listWorkspaceProjects': tuple(uuid),
  'projects.saveProject': tuple(projectInput),
  'projects.updateProjectProperties': tuple(projectPatch.extend({ workspaceId: uuid.optional() })),
  'projects.moveIssueToProject': tuple(object({ issueId: uuid, revision: positive, projectId: uuid.nullable(), workspaceId: uuid.optional(), confirmAccess: bool.optional() })),
  'projects.listProjectEvents': tuple(uuid, uuid.optional()),
  'projects.setProjectIssues': tuple(object({ id: uuid, revision: positive, issueIds: z.array(uuid), workspaceId: uuid.optional(), confirmAccess: bool.optional() })),
  'projects.getProjectLifecycleImpact': tuple(object({ id: uuid, workspaceId: uuid.optional() })),
  'projects.archiveProject': tuple(object({ id: uuid, revision: positive.optional(), workspaceId: uuid.optional() })),
  'projects.restoreProject': tuple(object({ id: uuid, revision: positive.optional(), workspaceId: uuid.optional() })),
  'projects.deleteProject': tuple(object({ id: uuid, revision: positive, confirmation: text(200), workspaceId: uuid.optional() })),
  'settings-activity.listSavedLogins': none,
  'settings-activity.deleteSavedLogin': oneId,
  'settings-activity.saveSavedLogin': tuple(object({ site: text(2048).min(1), account: text(4096).min(1).regex(/^[^\r\n\0]+$/), password: text(4096).min(1).regex(/^[^\r\n\0]+$/) })),
  'settings-activity.replaceSavedLoginPassword': tuple(uuid, text(4096).min(1).regex(/^[^\r\n\0]+$/)),
  'settings-activity.listSavedLoginUsage': oneId,
  'task-runs.pollTaskRuns': none,
  'task-runs.pollThreads': tuple(version.optional(), listPositions(200).optional()),
  'task-runs.syncThreadList': tuple(version.optional(), listPositions(200).optional()),
  'task-runs.findThreadReferences': z.union([
    tuple(uuid, text(120)),
    tuple(uuid, text(120), z.enum(['task', 'thread', 'pr', 'bot', 'device', 'subagent', 'plugin']).optional()),
    tuple(uuid, text(120), z.enum(['task', 'thread', 'pr', 'bot', 'device', 'subagent', 'plugin']).optional(), uuid.optional()),
  ]),
  'task-runs.listConversations': tuple(directoryInput),
  'list-views.listPullPins': oneId,
  'list-views.setPullPins': tuple(uuid, z.array(text(500)).min(1).max(100), bool),
  'list-views.listSavedViews': tuple(uuid, z.enum(savedViewScopes)),
  'list-views.saveView': tuple(saveViewInput),
  'list-views.deleteSavedView': tuple(uuid, uuid),
  'task-runs.listConversationSidebar': none,
  'task-runs.readConversationOrganization': tuple(conversationTargetInput),
  'task-runs.readThreadCost': z.union([tuple(uuid), tuple(uuid, z.enum(THREAD_COST_GROUPINGS))]),
  'task-runs.shareThread': oneId,
  'task-runs.revokeThreadShare': oneId,
  'task-runs.forkThread': z.union([oneId, tuple(uuid, z.enum(['full', 'summary']))]),
  'task-runs.updateThread': tuple(uuid, object({ taskId: uuid.nullable().optional(), tags: z.array(text(60)).optional(), folder: text(60).nullable().optional() })),
  'task-runs.deleteThread': oneId,
  'task-runs.restoreThread': oneId,
  'task-runs.threadAutomation': tuple(uuid, z.record(z.string(), z.unknown())),
  'task-runs.readThreadSummary': tuple(uuid),
  'task-runs.readSubagentRuns': tuple(uuid),
  'task-runs.readThreadWorkspace': tuple(uuid),
  'task-runs.readThreadMachineMetrics': tuple(uuid),
  'task-runs.readBotChatUploads': tuple(uuid),
  'task-runs.setConversationOrganization': tuple(conversationTargetInput, object({ field: z.enum(['archived', 'pinned']), value: bool })),
  'task-runs.renameConversation': tuple(conversationTargetInput, text(400)),
  'task-runs.regenerateConversationTitle': tuple(conversationTargetInput),
  'task-runs.deleteAllThreads': tuple(object({ workspaceId: uuid, confirm: z.literal(true) })),
  'task-runs.removeThread': tuple(uuid),
  'task-runs.undoRemoveThread': tuple(uuid),
  'task-runs.threadTags': z.union([tuple(uuid), tuple(uuid, z.array(text(64)).max(20))]),
  'task-runs.threadFolder': z.union([tuple(uuid), tuple(uuid, text(64).nullable())]),
  'task-runs.listThreadFolders': none,
  'task-runs.listComposerSlackChannels': z.union([none, tuple(uuid.optional())]),
  'task-runs.threadAutomationSeed': tuple(uuid),
  'task-runs.forkThreadFrom': tuple(object({ runId: uuid, itemId: text(200).min(1).nullable().optional(), mode: z.enum(['full', 'summary']), text: text(4000), requestId: uuid })),
  'team-relations.getIssueTeam': oneId,
  'team-relations.setIssueTeam': tuple(object({ issueId: uuid, teamId: uuid.nullable(), expectedTeamId: uuid.nullable() })),
  'team-relations.listProjectTeams': none,
  'team-relations.setProjectTeams': tuple(object({ projectId: uuid, revision: positive, teamIds: z.array(uuid).max(100), primaryTeamId: uuid.nullable() })),
  'teams.listTeams': none,
  'teams.loadTeamDirectory': inWorkspace,
  'teams.saveTeam': tuple(object({ id: uuid.optional(), workspaceId: uuid, name: text(120).trim().min(1), identifier: text(20).min(1), description: text(2000) })),
  'teams.listTeamMembers': tuple(uuid, workspace),
  'teams.changeTeamMember': tuple(object({ teamId: uuid, userId: id.optional(), action: z.enum(['join', 'leave', 'add', 'remove', 'owner', 'member']) })),
  // 删除团队: the server checks the workspace admin and that the typed name equals the team's (app/actions/teams.ts).
  'teams.getTeamDeletionImpact': tuple(uuid),
  'teams.deleteTeam': tuple(uuid, text(120)),
  'telegram.getTelegramIntegrationStatus': none,
  'telegram.createTelegramConnectLink': none,
  'telegram.disconnectTelegram': none,
  'tokens.listAccessTokens': inWorkspace,
  'tokens.createAccessToken': tuple(object({ name: text(200).trim().min(1), expiresAt: z.iso.datetime().nullish() }), workspace),
  'tokens.revokeAccessToken': tuple(object({ id: uuid }), workspace),
  'usage.getUsage': tuple(z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(), workspace),
  'usage.readTurnUsage': tuple(z.array(text(MAX_TURN_REF_LENGTH)).max(MAX_TURN_REFS), workspace),
  'user-secrets.listMySecrets': inWorkspace,
  'user-secrets.createMySecret': tuple(object({ ...secretBase, overrideWorkspace: bool.optional() }), workspace),
  'user-secrets.replaceMySecret': tuple(object({ id: uuid, value: secret.optional(), note: text(2000).optional() }), workspace),
  'user-secrets.deleteMySecret': tuple(object({ id: uuid }), workspace),
  'user-secrets.importMySecrets': tuple(object({ ...importBase, overrideWorkspace: bool.optional() }), workspace),
  'workspace-secrets.listSecrets': inWorkspace,
  'workspace-secrets.getE2BKeyCapability': inWorkspace,
  'workspace-secrets.createSecret': tuple(object({ ...secretBase, scope: scope.optional() }), workspace),
  'workspace-secrets.replaceSecret': tuple(object({ id: uuid, value: secret.optional(), note: text(2000).optional(), scope: scope.optional() }), workspace),
  'workspace-secrets.importSecrets': tuple(object({ ...importBase, scope }), workspace),
  'workspace-secrets.deleteSecret': tuple(object({ id: uuid }), workspace),
  'workspace-secrets.saveE2BKey': tuple(object({ apiKey: text(1024).min(1) }), workspace),
  'workspace-secrets.deleteE2BKey': inWorkspace,
  'workspace-settings.getWorkspaceGeneral': inWorkspace,
  'workspace-settings.getWorkspaceDeletionImpact': inWorkspace,
  'workspace-settings.getWorkspaceTransferTargets': inWorkspace,
  'workspace-settings.listArchivedBots': inWorkspace,
  'workspace-settings.updateWorkspace': tuple(updateWorkspaceInput.extend({ slug: slug.optional() }), workspace),
  'workspace-settings.transferWorkspace': tuple(id, workspace),
  'workspace-settings.deleteWorkspace': tuple(uuid, text(120).min(1)),
  'workspace-settings.takeOverArchivedBot': tuple(uuid, workspace),
  'workspace.createWorkspace': tuple(z.union([text(120).trim().min(1), object({ name: text(120).trim().min(1), slug })])),
  'agents.getReferencePreview': tuple(object({ issueId: uuid.nullable(), runId: uuid, references: z.array(object({ type: z.enum(['file','task','pr','thread','bot']), id: text(2048).min(1), offset: z.number().int().min(0).optional() })).max(20) })),
  'agents.btwIssueThreadMessage': tuple(object({ issueId: uuid.nullable(), runId: uuid, text: text(10_000).min(1), fromMessageId: uuid.nullable().optional() })),
  'agents.getThreadContextStats': tuple(object({ issueId: uuid.nullable(), runId: uuid })),
  'agents.compactThread': tuple(object({ issueId: uuid.nullable(), runId: uuid, instructions: text(4_000).optional() })),
  'agents.getThreadCommands': tuple(object({ issueId: uuid.nullable(), runId: uuid })),
  'agents.getThreadMachineOptions': tuple(object({ issueId: uuid.nullable(), runId: uuid })),
  'agents.setThreadMachineSize': tuple(object({ issueId: uuid.nullable(), runId: uuid, machineSize: text(32).min(1) })),
  'agents.setThreadCodexPlan': tuple(object({ issueId: uuid.nullable(), runId: uuid, enabled: z.boolean() })),
  'agents.listThreadEnvVars': tuple(object({ issueId: uuid.nullable(), runId: uuid })),
  'agents.setThreadEnvVar': tuple(object({ issueId: uuid.nullable(), runId: uuid, name: text(256).min(1), value: text(8192).min(1) })),
  'agents.deleteThreadEnvVar': tuple(object({ issueId: uuid.nullable(), runId: uuid, name: text(256).min(1) })),
  'agents.mentionThreadBot': tuple(object({ issueId: uuid.nullable(), runId: uuid, botId: uuid, text: text(10_000).min(1) })),
  'workspace.switchWorkspace': tuple(z.union([uuid, object({ workspaceId: workspace, accountId: id.optional() })])),
  'workspace.createWorkspaceInvitation': tuple(object({ workspaceId: uuid, emails: z.array(z.email().max(254)).min(1).max(20), role: z.enum(['admin', 'member']) })),
  'workspace.updateWorkspaceMember': tuple(object({ workspaceId: uuid, userId: id, role: z.enum(['admin', 'member']), status: z.enum(['active', 'suspended']), transferTo: id.optional() })),
  'workspace.revokeWorkspaceInvitation': tuple(uuid, uuid),
  'workspace.acceptWorkspaceInvitation': tuple(z.string().regex(/^[a-f0-9]{64}$/)),
} satisfies Record<string, z.ZodType>

export type DesktopActionName = keyof typeof desktopActionSchemas

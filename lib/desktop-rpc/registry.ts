import 'server-only'
import * as account from '@/app/actions/account'
import * as agents from '@/app/actions/agents'
import { changeQueuedThreadReply } from '@/app/actions/_internal/agents-thread-write'
import * as threadWorkspace from '@/app/actions/_internal/agents-workspace'
import * as appPolicy from '@/app/actions/app-policy'
import * as artifacts from '@/app/actions/artifacts'
import * as auditLog from '@/app/actions/audit-log'
import * as automations from '@/app/actions/automations'
import * as billing from '@/app/actions/billing'
import * as bots from '@/app/actions/bots'
import * as collaboration from '@/app/actions/collaboration'
import * as coordinator from '@/app/actions/coordinator'
import * as desktopNotifications from '@/app/actions/desktop-notifications'
import * as devices from '@/app/actions/devices'
import * as enabledModels from '@/app/actions/enabled-models'
import * as environments from '@/app/actions/environments'
import * as executionSettings from '@/app/actions/execution-settings'
import * as instructions from '@/app/actions/instructions'
import * as issueMetadata from '@/app/actions/issue-metadata'
import * as issueOperations from '@/app/actions/issue-operations'
import * as issuePrefix from '@/app/actions/issue-prefix'
import * as issueStates from '@/app/actions/issue-states'
import * as issues from '@/app/actions/issues'
import * as linearSync from '@/app/actions/linear-sync'
import * as linkPreview from '@/app/actions/link-preview'
import * as listViews from '@/app/actions/list-views'
import * as memory from '@/app/actions/memory'
import * as modelApiKeys from '@/app/actions/model-api-keys'
import * as modelOrder from '@/app/actions/model-order'
import * as onboarding from '@/app/actions/onboarding'
import * as opsMetrics from '@/app/actions/ops-metrics'
import * as passkeys from '@/app/actions/passkeys'
import * as personalPolicy from '@/app/actions/personal-policy'
import * as preferences from '@/app/actions/preferences'
import * as projectResources from '@/app/actions/project-resources'
import * as projects from '@/app/actions/projects'
import * as reviewSettings from '@/app/actions/review-settings'
import * as settings from '@/app/actions/settings'
import * as settingsActivity from '@/app/actions/settings-activity'
import * as taskDomain from '@/app/actions/task-domain'
import * as taskList from '@/app/actions/task-list'
import * as taskRuns from '@/app/actions/task-runs'
import * as teamRelations from '@/app/actions/team-relations'
import * as teams from '@/app/actions/teams'
import * as telegram from '@/app/actions/telegram'
import * as threadTitleSettings from '@/app/actions/thread-title-settings'
import * as tokens from '@/app/actions/tokens'
import * as usage from '@/app/actions/usage'
import * as userSecrets from '@/app/actions/user-secrets'
import * as workspace from '@/app/actions/workspace'
import * as workspaceSecrets from '@/app/actions/workspace-secrets'
import * as workspaceSettings from '@/app/actions/workspace-settings'

import { deleteTaskComment, editTaskComment, getTaskCommentState, setTaskCommentReaction } from '@/lib/task-comments/store'
import { desktopAccounts, desktopBootstrap, desktopSession, desktopWorkspaceLink } from './bootstrap'
import type { DesktopActions } from './handler'
import { desktopActionOutputSchemas } from './output-schemas'
import { createReadBatch } from './read-batch'
import { desktopActionSchemas, type DesktopActionName } from './schemas'

type Handler = (...args: never[]) => Promise<unknown>
type Namespace<Name> = Name extends `${infer Group}.${string}` ? Group : never
type Method<Name, Group extends string> = Name extends `${Group}.${infer Key}` ? Key : never
type Implementations = {
  [Group in Namespace<DesktopActionName>]: Record<Method<DesktopActionName, Group>, Handler>
}

// Check coverage at compile time, including methods whose wire names differ from the implementation.
const modules: Record<string, Record<string, Handler>> = {
  account,
  agents: { ...agents, ...threadWorkspace, changeQueuedThreadReply },
  'app-policy': appPolicy,
  artifacts,
  'audit-log': auditLog,
  automations,
  billing,
  bots: {
    ...bots,
    getBotInstructions: instructions.getBotInstructions,
    saveBotInstructions: instructions.updateBotInstructions,
  },
  collaboration,
  coordinator,
  desktop: {
    accounts: desktopAccounts,
    bootstrap: desktopBootstrap,
    readBatch: createReadBatch(() => desktopActions),
    session: desktopSession,
    workspaceLink: desktopWorkspaceLink,
  },
  'desktop-notifications': desktopNotifications,
  devices,
  'enabled-models': enabledModels,
  environments: {
    ...environments,
    getSnapshot: environments.getEnvironmentSnapshot,
    buildSnapshot: environments.buildEnvironmentSnapshot,
  },
  'execution-settings': executionSettings,
  'issue-metadata': issueMetadata,
  'issue-operations': issueOperations,
  'issue-prefix': issuePrefix,
  'issue-states': issueStates,
  issues,
  'linear-sync': linearSync,
  'link-preview': linkPreview,
  'list-views': listViews,
  memory,
  'model-api-keys': { ...modelApiKeys, refreshApiKeyDaybreak: modelApiKeys.refreshApiKeyDaybreakAction },
  'model-order': modelOrder,
  onboarding,
  'ops-metrics': opsMetrics,
  passkeys,
  'personal-policy': personalPolicy,
  preferences,
  'project-resources': {
    ...projectResources,
    getEnvironmentInstructions: instructions.getEnvironmentInstructions,
    saveEnvironmentInstructions: instructions.updateEnvironmentInstructions,
  },
  projects,
  'review-settings': reviewSettings,
  settings: { ...settings, getInstructionPreview: instructions.getInstructionPreview },
  'settings-activity': settingsActivity,
  'task-comments': { deleteTaskComment, editTaskComment, getTaskCommentState, setTaskCommentReaction },
  'task-domain': taskDomain,
  'task-list': taskList,
  'task-runs': taskRuns,
  'team-relations': teamRelations,
  teams,
  telegram,
  'thread-title-settings': threadTitleSettings,
  tokens,
  usage,
  'user-secrets': userSecrets,
  workspace,
  'workspace-secrets': workspaceSecrets,
  'workspace-settings': workspaceSettings,
} satisfies Implementations

// Bind only names in the closed input schema at startup. A request never resolves a module or export.
export const desktopActions: DesktopActions = Object.fromEntries(
  (Object.keys(desktopActionSchemas) as DesktopActionName[]).map(name => {
    const [group, method, extra] = name.split('.')
    const owner = Object.hasOwn(modules, group) && modules[group]
    const handler = owner && Object.hasOwn(owner, method) && owner[method]
    if (extra !== undefined || typeof handler !== 'function') throw new TypeError(`Missing RPC handler for ${name}`)
    return [name, {
      args: desktopActionSchemas[name],
      result: desktopActionOutputSchemas[name],
      invoke: (args: never[]) => handler(...args),
    }]
  }),
)

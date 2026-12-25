import 'server-only'
import * as settingsActions from '@/app/actions/settings'
import * as instructionActions from '@/app/actions/instructions'
import * as reviewSettingsActions from '@/app/actions/review-settings'
import * as taskDomainActions from '@/app/actions/task-domain'
import * as projectResourcesActions from '@/app/actions/project-resources'
import * as environmentActions from '@/app/actions/environments'
import * as enabledModels from '@/app/actions/enabled-models'
import * as account from '@/app/actions/account'
import * as passkeyActions from '@/app/actions/passkeys'
import * as agents from '@/app/actions/agents'
import * as appPolicy from '@/app/actions/app-policy'
import * as auditLog from '@/app/actions/audit-log'
import * as billing from '@/app/actions/billing'
import * as deviceSettingsActions from '@/app/actions/devices'
import * as opsMetricsActions from '@/app/actions/ops-metrics'
import * as collaboration from '@/app/actions/collaboration'
import * as coordinator from '@/app/actions/coordinator'
import * as desktopNotifications from '@/app/actions/desktop-notifications'
import * as executionSettings from '@/app/actions/execution-settings'
import * as issueMetadata from '@/app/actions/issue-metadata'
import * as issueOperations from '@/app/actions/issue-operations'
import * as issuePrefix from '@/app/actions/issue-prefix'
import * as linearSync from '@/app/actions/linear-sync'
import * as linkPreview from '@/app/actions/link-preview'
import * as memory from '@/app/actions/memory'
import * as modelApiKeys from '@/app/actions/model-api-keys'
import * as modelOrder from '@/app/actions/model-order'
import * as onboarding from '@/app/actions/onboarding'
import * as pendingActions from '@/app/actions/pending-actions'
import * as personalPolicy from '@/app/actions/personal-policy'
import * as preferences from '@/app/actions/preferences'
import * as settingsActivity from '@/app/actions/settings-activity'
import * as taskRuns from '@/app/actions/task-runs'
import * as teamRelations from '@/app/actions/team-relations'
import * as teams from '@/app/actions/teams'
import * as telegram from '@/app/actions/telegram'
import * as tokens from '@/app/actions/tokens'
import * as usage from '@/app/actions/usage'
import * as userSecrets from '@/app/actions/user-secrets'
import * as workspace from '@/app/actions/workspace'
import * as workspaceSecrets from '@/app/actions/workspace-secrets'
import * as workspaceSettings from '@/app/actions/workspace-settings'
import * as threadTitleSettings from '@/app/actions/thread-title-settings'
import * as taskCommentActions from '@/app/actions/task-comments'
import * as issueStateActions from '@/app/actions/issue-states'
import * as taskListActions from '@/app/actions/task-list'
import * as automations from '@/app/actions/automations'
import * as listViews from '@/app/actions/list-views'

export const rpcActionModules = {
  settingsActions,
  instructionActions,
  reviewSettingsActions,
  taskDomainActions,
  projectResourcesActions,
  environmentActions,
  enabledModels,
  actions0: account,
  passkeyActions,
  actions1: agents,
  actions2: appPolicy,
  actions4: auditLog,
  actions5: billing,
  deviceSettingsActions,
  opsMetricsActions,
  actions7: collaboration,
  actions8: coordinator,
  actions9: desktopNotifications,
  actions10: executionSettings,
  actions11: issueMetadata,
  actions12: issueOperations,
  actions13: issuePrefix,
  actions15: linearSync,
  actions16: linkPreview,
  actions17: memory,
  actions18: modelApiKeys,
  actions19: modelOrder,
  actions20: onboarding,
  actions21: pendingActions,
  actions22: personalPolicy,
  actions23: preferences,
  actions25: settingsActivity,
  actions26: taskRuns,
  actions27: teamRelations,
  actions28: teams,
  actions29: telegram,
  actions30: tokens,
  actions31: usage,
  actions32: userSecrets,
  actions33: workspace,
  actions34: workspaceSecrets,
  actions35: workspaceSettings,
  actions36: threadTitleSettings,
  taskCommentActions,
  issueStateActions,
  taskListActions,
  automations,
  listViews,
}

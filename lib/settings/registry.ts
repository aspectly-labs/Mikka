import { z } from 'zod'
import { gitAuthorEmailSchema, gitAuthorNameSchema } from '@mikka/protocol/device'
import type { ResolvedSetting, SettingSchemaEntry, SettingScope, SettingValue } from '@mikka/protocol/settings'
import { KEYBOARD_SHORTCUT_ACTIONS, keyboardShortcutSettingKey, normalizeKeyboardShortcut, type KeyboardShortcutSettingKey } from '@mikka/protocol/keyboard-shortcuts'
import { workVisibilitySchema } from '@mikka/protocol/work-visibility'
import { archiveIdleDays } from '@/lib/conversation-directory-input'
import { DEFAULT_DND_SCHEDULE, DND_DAYS, DND_TIME_PATTERN, NOTIFICATION_SOUNDS } from '@/lib/push-allowed'
import { DEFAULT_TITLE_TRIGGERS, THREAD_TITLE_TRIGGERS, TITLE_INSTRUCTIONS_MAX } from '@/lib/thread-title'
import { pullRequestBranchPrefix, pullRequestTitlePrefix, reviewIgnoredPaths, reviewModel, REVIEW_OUTPUTS, REVIEW_SEVERITIES } from '@/lib/code-review/settings-contract'
import { settingMetadata } from './metadata'

const RAIL_PAGE_IDS = ['chats', 'pulls', 'automations', 'suggestions', 'board', 'plugins', 'artifacts'] as const
const RUN_KEY_ACTIONS = ['steer', 'interrupt', 'queue'] as const
const SIDEBAR_LAYOUTS = ['hybrid', 'columns'] as const
const COLOR_SCHEMES = ['light', 'dark', 'system'] as const
const CODE_SIZES = ['default', 'small', 'large'] as const
const CHAT_FONTS = ['default', 'sans', 'system', 'readable'] as const
const DIFF_VIEWS = ['unified', 'split'] as const
const DIFF_COLORS = ['redGreen', 'blue'] as const
const HIDDEN_FILES = ['generated', 'none', 'all'] as const
const BACKGROUND_EFFECTS = ['none', 'colorful'] as const
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/
const UI_THEME_IDS = [
  'mikka', 'sakura', 'oled', 'softPurple', 'terminal', 'deepSea', 'forest',
  'warm', 'codeCyan', 'contrast', 'slate', 'lilac', 'bright', 'midnight',
] as const

export type ReviewSettingMirror =
  | { table: 'pull-request'; column: 'titlePrefix' | 'branchPrefix' | 'autoMerge' | 'draft' }
  | { table: 'code-review'; column: 'model' | 'severity' | 'ignoredPaths' | 'output' }

export interface SettingDefinition extends SettingSchemaEntry {
  guard: z.ZodType<SettingValue>
  /** Existing account preferences stay global; title overrides belong to one workspace. */
  personalContext: 'account' | 'workspace'
  mirror?: ReviewSettingMirror
}

const inherited = {
  scope: ['personal', 'workspace'] as SettingScope[], personalOverride: true,
  writeAccess: { personal: 'owner', workspace: 'admin' } as const,
}

const keyboardBinding = z.string().max(80).transform((raw, context) => {
  const value = normalizeKeyboardShortcut(raw)
  if (value === null) { context.addIssue({ code: 'custom', message: 'Invalid keyboard shortcut or reserved navigation key' }); return z.NEVER }
  return value
})
const shortcutFields = Object.fromEntries(KEYBOARD_SHORTCUT_ACTIONS.map(({ action, context, defaultBinding, metadataKey }): [KeyboardShortcutSettingKey, SettingDefinition] => [keyboardShortcutSettingKey(action), {
  key: keyboardShortcutSettingKey(action), scope: ['personal'], group: 'keyboard_shortcuts', page: 'shortcuts',
  ...settingMetadata(metadataKey), type: 'string', guard: keyboardBinding, defaultValue: defaultBinding,
  personalOverride: true, writeAccess: { personal: 'owner' }, personalContext: 'account', action, context,
}])) as Record<KeyboardShortcutSettingKey, SettingDefinition>

const personalAccount = {
  scope: ['personal'] as SettingScope[], personalOverride: true,
  writeAccess: { personal: 'owner' } as const,
  personalContext: 'account' as const,
}

const dndDaysGuard = z.array(z.enum(DND_DAYS)).max(7).refine(days => new Set(days).size === days.length, { message: 'Duplicate days' })

/** Adding a scalar field here gives it validation, typed persistence, reset and schema search. */
const fields = {
  archiveIdleAfterDays: {
    ...inherited, group: 'threads', page: 'threads',
    type: 'integer', guard: z.literal(archiveIdleDays), defaultValue: 30, options: [...archiveIdleDays],
    personalContext: 'account',
  },
  threadTitleInstructions: {
    ...inherited, group: 'threads', page: 'threads',
    type: 'string', guard: z.string().trim().max(TITLE_INSTRUCTIONS_MAX), defaultValue: '',
    personalContext: 'workspace',
  },
  threadTitleTriggers: {
    ...inherited, group: 'threads', page: 'threads',
    type: 'string', guard: z.enum(THREAD_TITLE_TRIGGERS), defaultValue: DEFAULT_TITLE_TRIGGERS, options: [...THREAD_TITLE_TRIGGERS],
    personalContext: 'workspace',
  },
  appearanceSync: {
    ...personalAccount, group: 'appearance', page: 'appearance',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  appearanceColorScheme: {
    ...personalAccount, group: 'appearance', page: 'appearance',
    type: 'string', guard: z.enum(COLOR_SCHEMES), defaultValue: 'system', options: [...COLOR_SCHEMES],
  },
  appearanceTheme: {
    ...personalAccount, group: 'appearance', page: 'appearance',
    type: 'string', guard: z.enum(UI_THEME_IDS), defaultValue: 'mikka', options: [...UI_THEME_IDS],
  },
  appearanceAccentColor: {
    ...personalAccount, group: 'appearance', page: 'appearance',
    type: 'string', guard: z.string().regex(HEX_COLOR_PATTERN), defaultValue: '#2365db',
  },
  appearanceBackgroundEffect: {
    ...personalAccount, group: 'appearance', page: 'appearance',
    type: 'string', guard: z.enum(BACKGROUND_EFFECTS), defaultValue: 'colorful', options: [...BACKGROUND_EFFECTS],
  },
  codeFontSize: {
    ...personalAccount, group: 'appearance', page: 'appearance',
    type: 'string', guard: z.enum(CODE_SIZES), defaultValue: 'default', options: [...CODE_SIZES],
  },
  chatFont: {
    ...personalAccount, group: 'appearance', page: 'appearance',
    type: 'string', guard: z.enum(CHAT_FONTS), defaultValue: 'default', options: [...CHAT_FONTS],
  },
  diffView: {
    ...personalAccount, group: 'appearance', page: 'appearance',
    type: 'string', guard: z.enum(DIFF_VIEWS), defaultValue: 'unified', options: [...DIFF_VIEWS],
  },
  diffColors: {
    ...personalAccount, group: 'appearance', page: 'appearance',
    type: 'string', guard: z.enum(DIFF_COLORS), defaultValue: 'redGreen', options: [...DIFF_COLORS],
  },
  hiddenFiles: {
    ...personalAccount, group: 'appearance', page: 'appearance',
    type: 'string', guard: z.enum(HIDDEN_FILES), defaultValue: 'generated', options: [...HIDDEN_FILES],
  },
  sidebarPages: {
    ...personalAccount, group: 'interface', page: 'preferences',
    type: 'string-array', guard: z.array(z.enum(RAIL_PAGE_IDS)).max(RAIL_PAGE_IDS.length), defaultValue: [...RAIL_PAGE_IDS], options: [...RAIL_PAGE_IDS],
  },
  sidebarLayout: {
    ...personalAccount, group: 'interface', page: 'preferences',
    type: 'string', guard: z.enum(SIDEBAR_LAYOUTS), defaultValue: 'hybrid', options: [...SIDEBAR_LAYOUTS],
  },
  pinPages: {
    ...personalAccount, group: 'interface', page: 'preferences',
    type: 'boolean', guard: z.boolean(), defaultValue: false,
  },
  openInDesktop: {
    ...personalAccount, group: 'interface', page: 'preferences',
    type: 'boolean', guard: z.boolean(), defaultValue: false,
  },
  scrollNewToTop: {
    ...personalAccount, group: 'interface', page: 'preferences',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  enterAction: {
    ...personalAccount, group: 'interface', page: 'preferences',
    type: 'string', guard: z.enum(RUN_KEY_ACTIONS), defaultValue: 'steer', options: [...RUN_KEY_ACTIONS],
  },
  modEnterAction: {
    ...personalAccount, group: 'interface', page: 'preferences',
    type: 'string', guard: z.enum(RUN_KEY_ACTIONS), defaultValue: 'interrupt', options: [...RUN_KEY_ACTIONS],
  },
  altEnterAction: {
    ...personalAccount, group: 'interface', page: 'preferences',
    type: 'string', guard: z.enum(RUN_KEY_ACTIONS), defaultValue: 'queue', options: [...RUN_KEY_ACTIONS],
  },
  gitAuthorName: {
    ...inherited, group: 'git', page: 'git',
    type: 'string', guard: gitAuthorNameSchema, defaultValue: '',
    personalContext: 'workspace',
  },
  gitAuthorEmail: {
    ...inherited, group: 'git', page: 'git',
    type: 'string', guard: gitAuthorEmailSchema, defaultValue: '',
    personalContext: 'workspace',
  },
  subagentMaxConcurrent: {
    scope: ['workspace'], group: 'threads', page: 'threads',
    type: 'integer', guard: z.number().int().min(1).max(20), defaultValue: 6,
    personalOverride: false, writeAccess: { workspace: 'admin' }, personalContext: 'workspace',
  },
  requireTwoFactor: {
    scope: ['workspace'], personalOverride: false, writeAccess: { workspace: 'admin' },
    group: 'identity', page: 'identity', personalContext: 'workspace',
    type: 'boolean', guard: z.boolean(), defaultValue: false,
  },
  skillPublishingPolicy: {
    scope: ['workspace'], personalOverride: false, writeAccess: { workspace: 'admin' },
    group: 'skills', page: 'skills', personalContext: 'workspace',
    type: 'string', guard: z.enum(['open', 'review', 'off']), defaultValue: 'open', options: ['open', 'review', 'off'],
  },
  prAutoOpen: {
    ...inherited,
    group: 'git', page: 'git', personalContext: 'workspace',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  prWakeOnReview: {
    ...inherited,
    group: 'git', page: 'git', personalContext: 'workspace',
    type: 'boolean', guard: z.boolean(), defaultValue: false,
  },
  prWakeOnCiFailure: {
    ...inherited,
    group: 'git', page: 'git', personalContext: 'workspace',
    type: 'boolean', guard: z.boolean(), defaultValue: false,
  },
  prWakeOnConflict: {
    ...inherited,
    group: 'git', page: 'git', personalContext: 'workspace',
    type: 'boolean', guard: z.boolean(), defaultValue: false,
  },
  prTitlePrefix: {
    ...inherited, group: 'git', page: 'git',
    type: 'string', guard: pullRequestTitlePrefix, defaultValue: '', personalContext: 'workspace', mirror: { table: 'pull-request', column: 'titlePrefix' },
  },
  prBranchPrefix: {
    ...inherited, group: 'git', page: 'git',
    type: 'string', guard: pullRequestBranchPrefix, defaultValue: 'mikka', personalContext: 'workspace', mirror: { table: 'pull-request', column: 'branchPrefix' },
  },
  prAutoMerge: {
    ...inherited, group: 'git', page: 'git',
    type: 'boolean', guard: z.boolean(), defaultValue: false, personalContext: 'workspace', mirror: { table: 'pull-request', column: 'autoMerge' },
  },
  prDraft: {
    ...inherited, group: 'git', page: 'git',
    type: 'boolean', guard: z.boolean(), defaultValue: false, personalContext: 'workspace', mirror: { table: 'pull-request', column: 'draft' },
  },
  codeReviewModel: {
    scope: ['workspace'], group: 'code-review', page: 'review-config',
    type: 'string', guard: reviewModel, defaultValue: '', personalOverride: false, writeAccess: { workspace: 'admin' }, personalContext: 'workspace', mirror: { table: 'code-review', column: 'model' },
  },
  codeReviewSeverity: {
    scope: ['workspace'], group: 'code-review', page: 'review-config',
    type: 'string', guard: z.enum(REVIEW_SEVERITIES), defaultValue: 'medium', options: [...REVIEW_SEVERITIES], personalOverride: false, writeAccess: { workspace: 'admin' }, personalContext: 'workspace', mirror: { table: 'code-review', column: 'severity' },
  },
  codeReviewIgnoredPaths: {
    scope: ['workspace'], group: 'code-review', page: 'review-config',
    type: 'string-array', guard: reviewIgnoredPaths, defaultValue: [], personalOverride: false, writeAccess: { workspace: 'admin' }, personalContext: 'workspace', mirror: { table: 'code-review', column: 'ignoredPaths' },
  },
  codeReviewOutput: {
    scope: ['workspace'], group: 'code-review', page: 'review-config',
    type: 'string', guard: z.enum(REVIEW_OUTPUTS), defaultValue: 'comments', options: [...REVIEW_OUTPUTS], personalOverride: false, writeAccess: { workspace: 'admin' }, personalContext: 'workspace', mirror: { table: 'code-review', column: 'output' },
  },
  workspaceInstructions: {
    scope: ['workspace'], group: 'instructions', page: 'instructions',
    type: 'string', guard: z.string().trim().max(2000), defaultValue: '',
    personalOverride: false, writeAccess: { workspace: 'admin' }, personalContext: 'workspace',
  },
  newWorkVisibility: {
    ...inherited, group: 'work-creation', page: 'general',
    type: 'string', guard: workVisibilitySchema, defaultValue: 'private', options: ['private', 'shared'],
    personalContext: 'workspace',
  },
  allowPrivateNewWork: {
    scope: ['workspace'], group: 'work-creation', page: 'general',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
    personalOverride: false, writeAccess: { workspace: 'admin' }, personalContext: 'workspace',
  },
  threadShareVisibility: {
    scope: ['workspace'], group: 'sharing', page: 'general',
    type: 'string', guard: z.enum(['private', 'workspace', 'link']), defaultValue: 'private', options: ['private', 'workspace', 'link'],
    personalOverride: false, writeAccess: { workspace: 'admin' }, personalContext: 'workspace',
  },
  artifactShareVisibility: {
    scope: ['workspace'], group: 'sharing', page: 'general',
    type: 'string', guard: z.enum(['private', 'workspace', 'link']), defaultValue: 'link', options: ['private', 'workspace', 'link'],
    personalOverride: false, writeAccess: { workspace: 'admin' }, personalContext: 'workspace',
  },
  protectManualThreadTitles: {
    ...inherited, group: 'threads', page: 'threads',
    type: 'boolean', guard: z.boolean(), defaultValue: true, personalContext: 'workspace',
  },
  keepPinnedThreadsActive: {
    ...inherited, group: 'threads', page: 'threads',
    type: 'boolean', guard: z.boolean(), defaultValue: true, personalContext: 'workspace',
  },
  memoryAutoApprove: {
    ...personalAccount, group: 'memory', page: 'instructions',
    type: 'boolean', guard: z.boolean(), defaultValue: false,
  },
  dndEnabled: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'boolean', guard: z.boolean(), defaultValue: DEFAULT_DND_SCHEDULE.enabled,
  },
  dndStart: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'string', guard: z.string().regex(DND_TIME_PATTERN), defaultValue: DEFAULT_DND_SCHEDULE.start,
  },
  dndEnd: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'string', guard: z.string().regex(DND_TIME_PATTERN), defaultValue: DEFAULT_DND_SCHEDULE.end,
  },
  dndDays: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'string-array', guard: dndDaysGuard, defaultValue: [...DEFAULT_DND_SCHEDULE.days], options: [...DND_DAYS],
  },
  notifyMobileDecide: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  notifyMobileReview: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  notifyMobileFinished: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  notifyMobileBriefing: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  notifyDesktopDecide: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  notifyDesktopReview: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  notifyDesktopFinished: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  notifyDesktopBriefing: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  notifyEmailInvitations: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'boolean', guard: z.boolean(), defaultValue: true,
  },
  notificationSound: {
    ...personalAccount, group: 'notifications', page: 'notifications',
    type: 'string', guard: z.enum(NOTIFICATION_SOUNDS), defaultValue: 'default', options: [...NOTIFICATION_SOUNDS],
  },
} satisfies Record<string, Omit<SettingDefinition, 'key' | 'label' | 'keywords'>>

type FieldKey = keyof typeof fields
const registeredFields = Object.fromEntries(
  (Object.keys(fields) as FieldKey[]).map(key => [key, { key, ...fields[key], ...settingMetadata(key) }]),
) as { [K in FieldKey]: (typeof fields)[K] & Pick<SettingDefinition, 'key' | 'label' | 'keywords'> }

export const SETTINGS_REGISTRY = { ...shortcutFields, ...registeredFields } satisfies Record<string, SettingDefinition>

export type SettingKey = keyof typeof SETTINGS_REGISTRY
export type SettingValueFor<K extends SettingKey> = z.output<(typeof SETTINGS_REGISTRY)[K]['guard']>

export function personalSettingWorkspace(field: Pick<SettingDefinition, 'personalContext'>, workspaceId: string): string | null {
  return field.personalContext === 'workspace' ? workspaceId : null
}

const STORED_COLUMN = { integer: '"integerValue"', boolean: '"booleanValue"', string: '"textValue"' } as const
type ScalarSettingKey = { [K in SettingKey]: (typeof SETTINGS_REGISTRY)[K]['type'] extends keyof typeof STORED_COLUMN ? K : never }[SettingKey]

/** One resolution rule for a query: the member's own value, then the workspace's, then the
 * registry default. `owner` and `workspace` are the caller's own placeholders. */
export function resolvedSettingSql(key: ScalarSettingKey, owner: string, workspace: string): string {
  const field = SETTINGS_REGISTRY[key]
  const column = STORED_COLUMN[field.type]
  const scope = personalSettingWorkspace(field, workspace) ?? 'NULL'
  const fallback = typeof field.defaultValue === 'string' ? `'${field.defaultValue.replaceAll("'", "''")}'` : String(field.defaultValue)
  return `coalesce((SELECT ${column} FROM personal_setting_values
      WHERE "userId"=${owner} AND "workspaceId" IS NOT DISTINCT FROM ${scope}::uuid AND key='${key}'),
    (SELECT ${column} FROM workspace_setting_values WHERE "workspaceId"=${workspace} AND key='${key}'),
    ${fallback})`
}

export function settingDefinition(key: string): SettingDefinition {
  if (!Object.hasOwn(SETTINGS_REGISTRY, key)) throw new z.ZodError([{ code: 'custom', path: [key], message: 'Unknown setting' }])
  return SETTINGS_REGISTRY[key as SettingKey]
}

export const settingsPatchInput = z.strictObject({ values: z.record(z.string().min(1).max(120), z.unknown()) })
export const settingsResetInput = z.strictObject({ group: z.string().min(1).max(100) })

/** Re-parse with each field's own guard even when a typed client already validated its input. */
export function parseSettingsPatch(scope: SettingScope, raw: unknown): Record<string, SettingValue | null> {
  const { values } = settingsPatchInput.parse(raw)
  if (!Object.keys(values).length || Object.keys(values).length > 100) throw new z.ZodError([{ code: 'custom', path: ['values'], message: 'Empty or oversized settings patch' }])
  return Object.fromEntries(Object.entries(values).map(([key, value]) => {
    const field = settingDefinition(key)
    if (!field.writeAccess[scope] || !field.scope.includes(scope) || (scope === 'personal' && !field.personalOverride)) {
      throw new z.ZodError([{ code: 'custom', path: ['values', key], message: 'Setting cannot be written in this scope' }])
    }
    return [key, value === null ? null : field.guard.parse(value)]
  }))
}

/** Null alone means inherit; false, zero and empty strings remain explicit overrides. */
export function resolveSettingValue(key: string, personal: SettingValue | null | undefined, workspace: SettingValue | null | undefined): ResolvedSetting {
  const field = settingDefinition(key)
  if (field.personalOverride && field.scope.includes('personal') && personal != null) return { value: field.guard.parse(personal), source: 'personal' }
  if (field.scope.includes('workspace') && workspace != null) return { value: field.guard.parse(workspace), source: 'workspace' }
  return { value: field.guard.parse(field.defaultValue), source: 'default' }
}

export function settingsSchema(): SettingSchemaEntry[] {
  return Object.values(SETTINGS_REGISTRY).map(({ guard: _guard, personalContext: _context, mirror: _mirror, ...entry }: SettingDefinition) => entry)
}

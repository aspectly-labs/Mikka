import 'server-only'
import { eq, sql } from 'drizzle-orm'
import type { SettingScope, SettingValue, SettingsView } from '@mikka/protocol/settings'
import { db } from '@/lib/db'
import { users } from '@/lib/db/schema'
import { workspaces } from '@/lib/db/workspace-schema'
import { workspaceDb } from '@/lib/workspace-db'
import { invalidateTaskWorkspaceOrganization } from '@/lib/task-workspace'
import { requireWorkspace } from '@/lib/workspace-access'
import { archivePreferenceChanged, threadDirectorySettingsChanged, workspaceListChanged } from '@/lib/live/lists'
import { wakeTokens, wakeWorkflowAfterCommit } from '@/lib/workflow-wake'
import { SETTINGS_REGISTRY, parseSettingsPatch, personalSettingWorkspace, settingDefinition, settingsResetInput, type SettingDefinition, type SettingKey } from './registry'
import { readRuntimeSettings, storedValue, writePersonalSetting } from './runtime'
import { workspaceSettingValues } from './schema'
import { validateAndMirrorKeyboardShortcuts } from './keyboard-shortcuts'
import { mirrorCodeReviewSetting } from '@/lib/code-review/settings-storage'
import { workCreationView } from './work-creation-policy'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Reader = Pick<typeof db, 'execute'>
export interface SettingsContext { userId: string; workspaceId: string }

async function readValues(context: SettingsContext, workspace: { kind: 'personal' | 'team'; requireTwoFactor: boolean | null }, database: Reader = db, scope: SettingScope = 'personal'): Promise<SettingsView> {
  const keys = Object.values(SETTINGS_REGISTRY).filter(field => scope === 'personal' || field.scope.includes(scope)).map(field => field.key as SettingKey)
  const values = await readRuntimeSettings(database, keys,
    { workspaceId: context.workspaceId, ...(scope === 'personal' ? { userId: context.userId, includeSendKey: true } : {}) })
  values.requireTwoFactor = workspace.requireTwoFactor == null
    ? { value: false, source: 'default' } : { value: workspace.requireTwoFactor, source: 'workspace' }
  return { workspaceId: context.workspaceId, values, workCreation: workCreationView(workspace.kind, values.newWorkVisibility, values.allowPrivateNewWork.value) }
}

/** Both API reads and background consumers re-admit the explicit workspace. */
export async function readSettings(context: SettingsContext, scope: SettingScope = 'personal'): Promise<SettingsView> {
  return workspaceDb.transaction(async tx => {
    const { workspace } = await requireWorkspace(tx, context.workspaceId, context.userId)
    return readValues(context, workspace, db, scope)
  })
}

async function writeRows(tx: Transaction, scope: SettingScope, context: SettingsContext, values: Record<string, SettingValue | null>) {
  if (scope === 'workspace' && Object.hasOwn(values, 'skillPublishingPolicy')) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'skill-publishing:' + context.workspaceId}, 0))`)
  }
  for (const [key, value] of Object.entries(values)) {
    if (key === 'requireTwoFactor') continue
    const field = settingDefinition(key)
    if (scope === 'personal') {
      await writePersonalSetting(tx, context.userId, personalSettingWorkspace(field, context.workspaceId), key, value)
    } else {
      const changed = storedValue(value)
      await tx.insert(workspaceSettingValues).values({ workspaceId: context.workspaceId, key, ...changed })
        .onConflictDoUpdate({ target: [workspaceSettingValues.workspaceId, workspaceSettingValues.key], set: changed })
    }
    if (field.mirror) await mirrorCodeReviewSetting(tx, scope, context, field.mirror, value)
  }
  if (scope === 'personal' && Object.hasOwn(values, 'archiveIdleAfterDays')) await archivePreferenceChanged(tx, context.userId)
  if (Object.hasOwn(values, 'keepPinnedThreadsActive') || scope === 'workspace' && Object.hasOwn(values, 'archiveIdleAfterDays')) {
    await threadDirectorySettingsChanged(tx, context.workspaceId, scope === 'personal' ? context.userId : undefined)
  }
  if (scope === 'workspace' && Object.hasOwn(values, 'subagentMaxConcurrent')) {
    // Raising capacity wakes the existing waiting workflows after commit; no new polling loop.
    const limit = Number(values.subagentMaxConcurrent ?? SETTINGS_REGISTRY.subagentMaxConcurrent.defaultValue)
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM (
      SELECT id,row_number() OVER (PARTITION BY "ownerId" ORDER BY "createdAt",id) AS position
      FROM bot_subagents WHERE "workspaceId"=${context.workspaceId} AND status='queued'
    ) waiting WHERE position<=${limit}`)
    for (const { id } of rows) wakeWorkflowAfterCommit(tx, wakeTokens.subagent(id))
  }
}

/** Membership/role stays locked through the app-data commit; the caller cannot supply a different target user. */
export async function writeSettings(context: SettingsContext, scope: SettingScope, raw: unknown): Promise<SettingsView> {
  const values = parseSettingsPatch(scope, raw)
  return workspaceDb.transaction(async workspaceTx => {
    const { workspace } = await requireWorkspace(workspaceTx, context.workspaceId, context.userId, scope === 'workspace')
    if (scope === 'workspace' && Object.hasOwn(values, 'requireTwoFactor')) {
      const required = values.requireTwoFactor === null ? null : values.requireTwoFactor === true
      await workspaceTx.update(workspaces).set({
        requireTwoFactor: required,
        twoFactorRequiredAt: required ? sql`coalesce(${workspaces.twoFactorRequiredAt},clock_timestamp())` : null,
      }).where(eq(workspaces.id, context.workspaceId))
      workspace.requireTwoFactor = required
      invalidateTaskWorkspaceOrganization(context.workspaceId)
    }
    const result = await db.transaction(async tx => {
      if (scope === 'personal') await tx.select({ id: users.id }).from(users).where(eq(users.id, context.userId)).for('no key update')
      if (scope === 'personal') await validateAndMirrorKeyboardShortcuts(tx, context.userId, values)
      await writeRows(tx, scope, context, values)
      return readValues(context, workspace, tx, scope)
    })
    // Pure keyboard writes already refresh this account's active workspaces.
    if (scope === 'workspace' || Object.keys(values).some(key => !settingDefinition(key).action)) {
      await workspaceListChanged(workspaceTx, context.workspaceId, ['workspace_settings'])
    }
    return result
  })
}

export async function resetSettings(context: SettingsContext, scope: SettingScope, raw: unknown): Promise<SettingsView> {
  const { group } = settingsResetInput.parse(raw)
  const values = Object.fromEntries(Object.values(SETTINGS_REGISTRY).filter((field: SettingDefinition) => field.group === group && field.scope.includes(scope))
    .map(field => [field.key, null]))
  return writeSettings(context, scope, { values })
}

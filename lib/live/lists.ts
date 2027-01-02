import { botGroups, groupParticipants } from './groups'
import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, bots, issues } from '../db/schema'
import type { workspaceDb } from '../workspace-db'
import { runtimeEnv } from '@/lib/env/server'
import { liveIdKey, publishLiveTargets, type Target } from './publish'
import { liveGatewayConfig, type LiveScope } from './scope'
import { ownerLiveScopes } from './owner-scope'

const dialect = new PgDialect()
type Database = Pick<PoolClient, 'query'>
export type OwnerListKind = 'thread_list' | 'task_run_list' | 'bot_chat_list' | 'device_list'
export type WorkspaceListKind = 'issue_list' | 'bot_list' | 'group_list' | 'workspace_settings' | 'schedule_list'
type ListKind = OwnerListKind | WorkspaceListKind | 'model_settings' | 'integration_settings'

const target = (scope: LiveScope, kinds: readonly ListKind[]): Target => ({
  scope, events: [...new Set(kinds)].map(kind => ({ kind, id: scope.workspaceId })),
})

/** A list key contains its already-known scope ID, never the changed entity. */
async function homeListTargets(workspaceDatabase: Database, ownerIds: readonly string[], kinds: readonly (OwnerListKind | 'workspace_settings' | 'issue_list')[]) {
  const homes = await ownerLiveScopes(workspaceDatabase, [...new Set(ownerIds)])
  return homes.map(scope => target(scope, kinds))
}

export async function workspaceScopes(workspaceDatabase: Database, workspaceId: string, owners: readonly string[] | null = null) {
  const { rows } = await workspaceDatabase.query<LiveScope>(
    `SELECT m."userId" AS "ownerId",w.id AS "workspaceId" FROM mikka_workspaces w
      JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m.status='active'
      WHERE w.id=$1 AND (w.kind='team' OR w."userId"=m."userId")
        AND ($2::text[] IS NULL OR m."userId"=ANY($2::text[]))`, [workspaceId, owners],
  )
  return rows
}

type IssueScope = { workspaceId: string | null }

/** A task invalidates only its immutable tenant's active members. */
export async function issueListTargets(
  database: Database, workspaceDatabase: Database, issueId: string, titleChanged = false, previous: readonly LiveScope[] = [],
): Promise<Target[]> {
  const issueStmt = dialect.sqlToQuery(sql`SELECT id,"userId",scope,"workspaceId" FROM ${issues} WHERE id=${issueId} AND "ownershipState"='bound'`)
  const { rows: [issue] } = await database.query<IssueScope>(issueStmt.sql, issueStmt.params)
  // Read run owners before checking membership so both lists use the same fresh audience.
  const ownersStmt = dialect.sqlToQuery(sql`SELECT DISTINCT "userId" FROM ${agentRuns} WHERE "issueId"=${issueId}`)
  const { rows: owners } = titleChanged && issue?.workspaceId
    ? await database.query<{ userId: string }>(ownersStmt.sql, ownersStmt.params)
    : { rows: [] }
  const runOwners = new Set(owners.map(owner => owner.userId))
  const scopes = issue?.workspaceId ? await workspaceScopes(workspaceDatabase, issue.workspaceId) : []
  const targets = scopes.map(scope => target(scope, runOwners.has(scope.ownerId) ? ['issue_list', 'task_run_list'] : ['issue_list']))
  if (!titleChanged) return targets
  // Former members may clear their own chat preview, never a former tenant's keys.
  const homes = await homeListTargets(workspaceDatabase, [...scopes, ...previous].map(scope => scope.ownerId), ['bot_chat_list'])
  return mergeTargets([...targets, ...homes])
}

/** Only actual participants receive a private group's list invalidation. A
 * removed participant may receive the same known workspace list key to clear
 * that row; no group ID, new membership or message crosses the channel. */
async function groupListTargets(database: Database, workspaceDatabase: Database, conversationId: string, removedUserId: string | null = null) {
  const group = await groupParticipants(database, conversationId, removedUserId)
  if (!group) return []
  return (await workspaceScopes(workspaceDatabase, group.workspaceId, group.members)).map(scope => target(scope, ['group_list']))
}

async function botListTargets(workspace: Database, { ownerId, workspaceId }: LiveScope) {
  const scopes = await workspaceScopes(workspace, workspaceId, [ownerId])
  return [
    ...scopes.map(scope => target(scope, ['bot_list', 'thread_list', 'task_run_list'])),
    ...await homeListTargets(workspace, [ownerId], ['bot_chat_list']),
  ]
}

function mergeTargets(targets: readonly Target[]): Target[] {
  const merged = new Map<string, Target>()
  for (const value of targets) {
    const key = JSON.stringify(value.scope)
    let current = merged.get(key)
    if (!current) { current = { scope: value.scope, events: [] }; merged.set(key, current) }
    for (const event of value.events) if (!current.events.some(existing => existing.kind === event.kind && existing.id === event.id)) current.events.push(event)
  }
  return [...merged.values()]
}

type Resolve = (database: Database, workspaceDatabase: Database) => Promise<Target[]>

function changed(executor: object, key: string, resolve: Resolve) {
  return publishLiveTargets(executor, `list:${key}`, async (database, workspace) =>
    mergeTargets(await resolve(database, workspace)))
}

/** Both state and completed reply previews follow the run's persisted owner and tenant.
 * A reply preview changes threads only; it cannot refresh every board card. */
export async function runListChanged(executor: object, runId: string, previewOnly = false) {
  await changed(executor, `run:${runId}:${previewOnly ? 'reply' : 'state'}`, async (database, workspace) => {
    const runStmt = dialect.sqlToQuery(sql`SELECT "userId","issueId" FROM ${agentRuns} WHERE id=${runId}`)
    const { rows: [run] } = await database.query<{ userId: string; issueId: string | null }>(runStmt.sql, runStmt.params)
    if (!run) return []
    const { threadLiveReferences } = await import('./panels')
    const [reference] = await threadLiveReferences(database, workspace, [runId], run.userId)
    return reference?.workspaceId ? [target({ ownerId: run.userId, workspaceId: reference.workspaceId },
      previewOnly || !run.issueId ? ['thread_list'] : ['thread_list', 'task_run_list'])] : []
  })
  // The run's cards in its own bot's chat show its state; a reply preview is not a state change.
  if (!previewOnly) {
    await (await import('./chats')).runBotChatChanged(executor, runId)
  }
}
export const issueListChanged = async (executor: object, issueId: string, titleChanged = false) => {
  await changed(executor, `issue:${issueId}:${titleChanged ? 'title' : 'content'}`, (db, workspace) => issueListTargets(db, workspace, issueId, titleChanged))
}
export const botListChanged = (executor: object, botId: string) => changed(executor, `bot:${botId}`, async (db, workspace) => {
  const botStmt = dialect.sqlToQuery(sql`SELECT "ownerId","workspaceId" FROM ${bots} WHERE id=${botId}`)
  const { rows: [bot] } = await db.query<LiveScope>(botStmt.sql, botStmt.params)
  return bot ? botListTargets(workspace, bot) : []
})
/** A deleted bot has no row to read its scope from: the same lists as botListChanged, from its owner and workspace. */
export const botRemovedChanged = (executor: object, ownerId: string, workspaceId: string) =>
  changed(executor, `bot-removed:${ownerId}:${workspaceId}`, (_db, workspace) => botListTargets(workspace, { ownerId, workspaceId }))
/** Each group a Bot is in re-reads its list row, for its members only: the row carries the Bot's face (GroupSummary.bots). */
export const botGroupsChanged = (executor: object, botId: string) => changed(executor, `bot-groups:${botId}`, async (db, workspace) => {
  const groups = await botGroups(db, botId)
  return (await Promise.all(groups.map(id => groupListTargets(db, workspace, id)))).flat()
})
export const groupListChanged = (executor: object, conversationId: string, removedUserId: string | null = null) => changed(executor, `group:${conversationId}:${removedUserId ?? ''}`, (db, workspace) => groupListTargets(db, workspace, conversationId, removedUserId))
export const groupListReadChanged = (executor: object, conversationId: string, ownerId: string) => changed(executor, `group-read:${conversationId}:${ownerId}`, async (db, workspace) => (await groupListTargets(db, workspace, conversationId)).filter(value => value.scope.ownerId === ownerId))
/** Only the reader's channel in the selected workspace consumes this receipt. */
export const threadReadChanged = (executor: object, ownerId: string, workspaceId: string, kind: 'thread_list' | 'group_list' = 'thread_list') =>
  changed(executor, `thread-read:${workspaceId}:${ownerId}:${kind}`, async (_db, workspace) =>
    (await workspaceScopes(workspace, workspaceId, [ownerId])).map(scope => target(scope, [kind])))
/** A personal archive interval affects this reader's directories in each active workspace. */
export const archivePreferenceChanged = (executor: object, ownerId: string) => changed(executor, `archive-preference:${ownerId}`, async (_db, workspace) => {
  return (await ownerWorkspaceScopes(workspace, ownerId)).map(scope => target(scope, ['thread_list', 'group_list']))
})
/** Workspace defaults affect its members; a scoped personal pin preference affects only that reader. */
export const threadDirectorySettingsChanged = (executor: object, workspaceId: string, ownerId?: string) =>
  changed(executor, `directory-settings:${workspaceId}:${ownerId ?? 'workspace'}`, async (_db, workspace) =>
    (await workspaceScopes(workspace, workspaceId, ownerId ? [ownerId] : null)).map(scope => target(scope, ['thread_list', 'group_list'])))
export const ownerListChanged = (executor: object, ownerId: string, kinds: readonly OwnerListKind[]) => changed(executor, `owner:${ownerId}:${liveIdKey(kinds)}`, (_db, workspace) => homeListTargets(workspace, [ownerId], kinds))
/** 自动化: a workspace's schedules, their next run and their history. */
export const scheduleListChanged = (executor: object, workspaceId: string) => workspaceListChanged(executor, workspaceId, ['schedule_list'])
export const workspaceListChanged = (executor: object, workspaceId: string, kinds: readonly WorkspaceListKind[]) =>
  changed(executor, `workspace:${workspaceId}:${liveIdKey(kinds)}`, async (_db, workspace) =>
    (await workspaceScopes(workspace, workspaceId)).map(scope => target(scope, kinds)))

/** Personal prefixes and owner profile labels are resolved while reading the
 * list. Refresh only the owner's actual issue scopes, with no issue IDs on the
 * wire, when that persisted display metadata changes. */
export const ownerIssueListsChanged = (executor: object, ownerId: string) => changed(executor, `owner-issues:${ownerId}`, async (database, workspace) => {
  const tasksStmt = dialect.sqlToQuery(sql`SELECT DISTINCT "workspaceId" FROM ${issues} WHERE "userId"=${ownerId} AND "ownershipState"='bound'`)
  const { rows: tasks } = await database.query<{ workspaceId: string }>(tasksStmt.sql, tasksStmt.params)
  const { rows: scopes } = tasks.length ? await workspace.query<LiveScope>(`SELECT DISTINCT m."userId" AS "ownerId",w.id AS "workspaceId"
    FROM mikka_workspaces w
    JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m.status='active'
    WHERE w.id=ANY($1::uuid[])`, [tasks.map(task => task.workspaceId)]) : { rows: [] }
  return [...scopes.map(scope => target(scope, ['issue_list'])), ...await homeListTargets(workspace, [ownerId], ['issue_list'])]
})

/** A profile update can change a member avatar in settings and issue rows.
 * Membership comes from the workspace database; content still needs its own
 * ordinary authorized read after this no-content list invalidation. */
export const ownerProfileListsChanged = (executor: object, ownerId: string) => changed(executor, `owner-profile:${ownerId}`, async (_database, workspace) => {
  const { rows: scopes } = await workspace.query<LiveScope>(`SELECT DISTINCT audience."userId" AS "ownerId",w.id AS "workspaceId"
    FROM mikka_workspaces w JOIN mikka_workspace_members source ON source."workspaceId"=w.id AND source."userId"=$1 AND source.status='active'
    JOIN mikka_workspace_members audience ON audience."workspaceId"=w.id AND audience.status='active'`, [ownerId])
  return scopes.map(scope => target(scope, ['workspace_settings', 'issue_list']))
})

/**
 * 模型与订阅 changed for an account: a subscription connected, paused or removed, its allowance or model list read
 * again, its order changed. Only the two settings sections listen (`model_settings`), never the app-wide preloader.
 * The account itself re-reads in every workspace it is an active member of (its subscriptions are its own there).
 * Subscriptions serve their owner only (decision 2026-11-17), so no teammate re-reads. No connection, model or quota crosses.
 */
async function accountSettingsTargets(workspaceDatabase: Database, ownerId: string, kind: 'model_settings' | 'integration_settings' | 'workspace_settings'): Promise<Target[]> {
  const { rows: memberships } = await workspaceDatabase.query<{ workspaceId: string }>(`SELECT "workspaceId" FROM mikka_workspace_members WHERE "userId"=$1 AND status='active'`, [ownerId])
  return memberships.map(({ workspaceId }) => target({ ownerId, workspaceId }, [kind]))
}
export const ownerIntegrationSettingsTargets = (_database: Database, workspaceDatabase: Database, ownerId: string) => accountSettingsTargets(workspaceDatabase, ownerId, 'integration_settings')
/** Best effort: an action that already succeeded never fails on its invalidation (the page's own response updates it). */
export const ownerSettingsChanged = (executor: object, ownerId: string) => changed(executor, `owner-settings:${ownerId}`, (_db, workspace) => accountSettingsTargets(workspace, ownerId, 'model_settings'))
  .catch(() => console.warn('[live] settings invalidation unavailable'))
/** Device-side connection checks finish after the initiating settings response. */
export const ownerIntegrationSettingsChanged = (executor: object, ownerId: string) => changed(executor, `integration-settings:${ownerId}`, (database, workspace) => ownerIntegrationSettingsTargets(database, workspace, ownerId))
  .catch(() => console.warn('[live] integration settings invalidation unavailable'))
/** Linear OAuth completion uses its attempt ID in the commit-effect key so unrelated updates cannot coalesce it away. */
export const ownerLinearAuthChanged = (executor: object, ownerId: string, attemptId: string) => changed(executor, `integration-settings:${ownerId}:linear:${attemptId}`, (database, workspace) => ownerIntegrationSettingsTargets(database, workspace, ownerId))
  .catch(() => console.warn('[live] linear auth invalidation unavailable'))

/** Account-level keyboard settings refresh only their owner in every active
 * workspace. The existing key contains a workspace ID, never bindings. */
export const ownerKeyboardShortcutTargets = (_database: Database, workspace: Database, ownerId: string) => accountSettingsTargets(workspace, ownerId, 'workspace_settings')
export const ownerKeyboardShortcutsChanged = (executor: object, ownerId: string) => changed(executor, `owner-shortcuts:${ownerId}`, (database, workspace) => ownerKeyboardShortcutTargets(database, workspace, ownerId))
  .catch(() => console.warn('[live] keyboard settings invalidation unavailable'))

async function ownerWorkspaceScopes(workspace: Database, ownerId: string) {
  const { rows } = await workspace.query<LiveScope>(`SELECT m."userId" AS "ownerId",w.id AS "workspaceId"
    FROM mikka_workspaces w JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m.status='active'
    WHERE m."userId"=$1 AND (w.kind='team' OR w."userId"=$1)`, [ownerId])
  return rows
}

/** A Linear connection is owner-specific, but its settings appear in each of
 * that owner's active workspaces. Publish only a content-free settings event
 * to those owner channels after the connection transaction commits. */
export async function ownerWorkspaceSettingsTargets(_database: Database, workspace: Database, ownerId: string): Promise<Target[]> {
  return (await ownerWorkspaceScopes(workspace, ownerId)).map(scope => target(scope, ['workspace_settings']))
}
export const ownerWorkspaceSettingsChanged = (executor: object, ownerId: string) => changed(executor, `owner-workspace-settings:${ownerId}`, (database, workspace) => ownerWorkspaceSettingsTargets(database, workspace, ownerId))
  .catch(() => console.warn('[live] workspace settings invalidation unavailable'))

/** The account's workspace directory and personal issue identifiers are read
 * across selected workspaces. Their transport still uses the actual owned
 * home, and carries only that known list key. */
export const ownerWorkspaceListsChanged = (executor: object, ownerId: string, kinds: readonly ('workspace_settings' | 'issue_list')[]) =>
  changed(executor, `owner-workspaces:${ownerId}:${liveIdKey(kinds)}`, (_db, workspace) => homeListTargets(workspace, [ownerId], kinds))

/** Capture only actual active members through the writer's locked workspace
 * transaction. A removed member may clear this known list after COMMIT; this
 * snapshot never grants a ticket or authorizes a subsequent content read. */
export async function workspaceListScopesBeforeChange(executor: Pick<typeof workspaceDb, 'execute'>, workspaceId: string): Promise<LiveScope[]> {
  if (!liveGatewayConfig(runtimeEnv())) return []
  const { rows } = await executor.execute<LiveScope>(sql`SELECT m."userId" AS "ownerId",w.id AS "workspaceId" FROM mikka_workspaces w
    JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m.status='active'
    WHERE w.id=${workspaceId} AND (w.kind='team' OR w."userId"=m."userId")`)
  return rows
}

/** After deletion only the former members' freshly resolved homes can refresh.
 * A surviving workspace also invalidates its own lists on membership changes. */
export const workspaceListScopeChanged = (
  executor: object, workspaceId: string, previous: readonly LiveScope[], state: 'present' | 'deleted' = 'present',
) => changed(executor, `workspace-scope:${workspaceId}`, async (_db, workspace) => {
  const former = previous.filter(scope => scope.workspaceId === workspaceId)
  const scopes = state === 'deleted' ? former : [...former, ...await workspaceScopes(workspace, workspaceId)]
  const homes = await homeListTargets(workspace, scopes.map(scope => scope.ownerId), ['workspace_settings', 'bot_chat_list', 'task_run_list', 'thread_list'])
  if (state === 'deleted') return homes
  const targets = scopes.map(scope => target(scope, ['workspace_settings', 'issue_list', 'bot_list', 'group_list']))
  return [...targets, ...homes]
})

/** Called with the actual locked issue before its scope changes. */
export async function issueListScopesBeforeChange(issue: IssueScope): Promise<LiveScope[]> {
  if (!liveGatewayConfig(runtimeEnv()) || !issue.workspaceId) return []
  try {
    const { workspacePool } = await import('../workspace-db')
    return await workspaceScopes(workspacePool, issue.workspaceId)
  } catch {
    console.warn('[live] list scope capture unavailable')
    return []
  }
}

/** Old list and citation previews must clear after the same durable scope
 * transition. They receive only their own known list key, never an issue ID. */
export const issueListScopeChanged = (executor: object, issueId: string, previous: readonly LiveScope[]) => changed(executor, `issue-scope:${issueId}`, async (db, workspace) => {
  const current = await issueListTargets(db, workspace, issueId, true, previous)
  const { rows } = previous.length ? await workspace.query<LiveScope>(
    `SELECT s."ownerId",s."workspaceId" FROM jsonb_to_recordset($1::jsonb) AS s("ownerId" text,"workspaceId" uuid)
      JOIN mikka_workspaces w ON w.id=s."workspaceId"
      JOIN mikka_workspace_members m ON m."workspaceId"=s."workspaceId" AND m."userId"=s."ownerId" AND m.status='active'`, [JSON.stringify(previous)]) : { rows: [] }
  return [...current, ...rows.map(scope => target(scope, ['issue_list']))]
})

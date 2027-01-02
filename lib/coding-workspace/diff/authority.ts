import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { CodingWorkspaceError, type RunWorktreeIdentity } from '@mikka/protocol/coding-workspace'
import { runRepositoryIdentity, type RunRepositoryIdentity } from '@mikka/protocol/coding-workspace-review'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { agentRuns } from '../../db/schema'
import { issueForUser } from '../../issue-access'
import type { ProjectExecutionSnapshot } from '../../project-resources/contracts'
import { pgStatement } from '../../tenant-data/pg-statement'
import { tokenWorkspace } from '../../tokens/principal'
import { withWorkspaceAuthority, type WorkspaceAuthorizedActor, type WorkspaceAuthorityLease, type WorkspaceAuthorityOptions } from '../authority'
import { resolveRunWorktree, type WorkspaceActor, type WorkspaceQuery } from '../identity'
import { canonicalRepositoryKey, findRunRepository, matchesAdmittedSiblingRepository, resolveRunRepositories } from '../repositories'
import { reviewBoardId } from './board-id'

export { reviewBoardId } from './board-id'

export type ReviewActor = WorkspaceAuthorizedActor
export type ReviewScope = { identity: RunRepositoryIdentity; taskId: string | null; boardId: string; status: string; stopped: boolean }
const denied = () => new CodingWorkspaceError('workspace_not_found')
export type RetainedReviewBoard = { id: string; workspaceId: string; taskId: string | null; runId: string | null; repositoryKey: string }
export function assertRetainedReviewBoard(scope: ReviewScope, board: RetainedReviewBoard) {
  if (board.id !== scope.boardId || board.workspaceId !== scope.identity.workspaceId || board.taskId !== scope.taskId
    || board.runId !== (scope.taskId ? null : scope.identity.runId) || board.repositoryKey !== scope.identity.repositoryKey) throw denied()
}

/** Historical access grants only retained artifacts. It never establishes
 * device access, and never changes the existing private thread-detail ACL. */
export async function resolveReviewScope(database: WorkspaceQuery, membership: WorkspaceQuery, actor: WorkspaceActor,
  runId: string, repoId: string): Promise<ReviewScope> {
  const scope = await retainedReviewScope(database, actor.workspaceId, runId, repoId)
  const member = await membership.query(`SELECT 1 FROM mikka_workspaces w JOIN mikka_workspace_members m ON m."workspaceId"=w.id
    WHERE w.id=$1 AND m."userId"=$2 AND m.status='active'`, [actor.workspaceId, actor.userId])
  if (!member.rowCount) throw denied()
  if (scope.taskId) {
    if (!await issueForUser({ id: actor.userId, [tokenWorkspace]: actor.workspaceId }, scope.taskId, false,
      drizzle(database as Pool), { withoutBody: true })) throw denied()
  } else if (scope.identity.ownerId !== actor.userId) throw denied()
  return scope
}

/** Retained host provenance only, never viewer permission or live authority.
 * Internal dispatch/claim readers already hold their own admission; they must
 * resolve this original binding instead of trusting identity inside JSON. */
export async function retainedReviewScope(database: WorkspaceQuery, workspaceId: string,
  runId: string, repoId: string): Promise<ReviewScope> {
  const { rows: [row] } = await database.query<{
    runId: string; repoId: string; ownerId: string; workspaceId: string; repositoryKey: string;
    userId: string; issueId: string | null; status: string; stopped: boolean;
    runRepoId?: string | null;
    frozenWorkspace: string | null; admissionWorkspace: string | null; projectWorkspace: string | null;
    frozenKey: string | null; projectKey: string | null; publicationKey: string | null;
    execution?: ProjectExecutionSnapshot | null; threadScoped?: boolean; startupRepositories?: unknown;
  }>(...pgStatement(sql`SELECT b.*,r."userId",r."issueId",r.status,r."stopRequestedAt" IS NOT NULL AS stopped,
    r."deviceRepoId" AS "runRepoId",
    r."agentDefinition"#>>'{executionIdentity,workspaceId}' AS "frozenWorkspace",
    r."agentDefinition"#>>'{repositoryAdmission,workspaceId}' AS "admissionWorkspace",
    r."agentDefinition"#>>'{projectExecution,workspaceId}' AS "projectWorkspace",
    r."agentDefinition"#>>'{repositoryAdmission,remoteKey}' AS "frozenKey",
    r."agentDefinition"#>>'{projectExecution,repositoryKey}' AS "projectKey",p."remoteKey" AS "publicationKey",
    r."agentDefinition"->'projectExecution' AS execution,
    COALESCE((r."agentDefinition"->'projectEnvironment'->>'threadScoped') = 'true', false) AS "threadScoped",
    r."agentDefinition"->'projectEnvironment'->'startupRepositories' AS "startupRepositories"
    FROM coding_workspace_bindings b JOIN ${agentRuns} r ON r.id=b."runId" AND r."userId"=b."ownerId"
    LEFT JOIN run_publications p ON p."runId"=r.id AND p."userId"=r."userId" AND p."remoteKey"=b."repositoryKey"
    WHERE b."runId"=${runId} AND b."repoId"=${repoId} AND b."workspaceId"=${workspaceId}`))
  if (!row || [row.frozenWorkspace, row.admissionWorkspace, row.projectWorkspace].some(value => value && value !== row.workspaceId)) {
    throw denied()
  }
  const admittedSibling = matchesAdmittedSiblingRepository(
    { deviceRepoId: row.runRepoId ?? null, execution: row.execution, threadScoped: row.threadScoped, startupRepositories: row.startupRepositories },
    row.repoId,
    row.repositoryKey,
  )
  const keysValid = admittedSibling
    ? (!row.publicationKey || row.publicationKey === row.repositoryKey) && (!row.frozenKey || !row.projectKey || row.frozenKey === row.projectKey)
    : ![row.frozenKey, row.projectKey, row.publicationKey].some(value => value && value !== row.repositoryKey)
  if (!keysValid) throw denied()
  const identity = runRepositoryIdentity.parse({ version: 1, runId, repoId, ownerId: row.ownerId,
    workspaceId: row.workspaceId, repositoryKey: row.repositoryKey })
  return { identity, taskId: row.issueId, boardId: reviewBoardId(identity, row.issueId), status: row.status, stopped: row.stopped }
}

/** Only a fresh live resolution may introduce an immutable historical binding.
 * A same-name repository found later cannot repair missing legacy evidence. */
async function retainBinding(database: WorkspaceQuery, membership: WorkspaceQuery, actor: WorkspaceActor, expected: RunWorktreeIdentity) {
  const current = await resolveRunWorktree(database, membership, actor, expected.runId, expected.repoId)
  if (current.identity.bindingId !== expected.bindingId) throw new CodingWorkspaceError('workspace_version_conflict')
  const value = current.identity
  await database.query(`INSERT INTO coding_workspace_bindings ("runId","repoId","ownerId","workspaceId","repositoryKey")
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT ("runId","repoId") DO NOTHING`,
  [value.runId, value.repoId, value.ownerId, value.workspaceId, value.repositoryKey])
  const { rows: [saved] } = await database.query<{ ownerId: string; workspaceId: string; repositoryKey: string }>(
    'SELECT "ownerId","workspaceId","repositoryKey" FROM coding_workspace_bindings WHERE "runId"=$1 AND "repoId"=$2', [value.runId, value.repoId])
  if (!saved || saved.ownerId !== value.ownerId || saved.workspaceId !== value.workspaceId || saved.repositoryKey !== value.repositoryKey)
    throw new CodingWorkspaceError('workspace_version_conflict')
}

type HistoricalBindingRow = {
  ownerId: string; issueId: string | null; threadId: string | null; status: string; worktreePath: string | null;
  runWorkspace: string | null; runRepoId: string | null;
  deviceId: string | null; repoId: string | null; repositoryKey: string | null; remoteUrl: string | null; baseBranch: string | null;
  frozenWorkspace: string | null; admissionWorkspace: string | null; projectWorkspace: string | null;
  frozenKey: string | null; projectKey: string | null;
  execution: ProjectExecutionSnapshot | null; threadScoped: boolean; startupRepositories: unknown;
  publicationKeys: string[] | null;
}

type HistoricalBindingCheck =
  | { status: 'ready'; row: HistoricalBindingRow & { deviceId: string; repoId: string; repositoryKey: string }; workspaceId: string }
  | { status: 'unavailable' }
  | { status: 'denied' }

function historicalPrimaryValid(row: HistoricalBindingRow, isPrimary: boolean): boolean {
  if (isPrimary || row.remoteUrl !== null) {
    return Boolean(row.repositoryKey) && repositoryBindingMatches(row.repositoryKey!, row.remoteUrl, { allowFile: true })
      && ![row.frozenKey, row.projectKey].some(value => value && value !== row.repositoryKey)
  }
  return Boolean(row.threadId) && row.repositoryKey === `thread:${row.threadId}` && !row.frozenKey && !row.projectKey
}

/** Inspects whether a stopped/unbound Run has provable host repository
 * provenance. Enforces tenant, ownership, workspace, and repoId discrimination
 * before returning 'unavailable' for absent devices/provenance or pre-checkout runs. */
async function inspectHistoricalBinding(
  client: PoolClient,
  workspace: PoolClient,
  actor: ReviewActor,
  runId: string,
  expectedRepoId: string,
): Promise<HistoricalBindingCheck> {
  const { rows: [row] } = await client.query<HistoricalBindingRow>(...pgStatement(sql`SELECT r."userId" AS "ownerId",r."issueId",r.thread_id AS "threadId",
    r.status,r."worktreePath",r."workspaceId" AS "runWorkspace",r."deviceRepoId" AS "runRepoId",
    d.id AS "deviceId",p.id AS "repoId",p."repoPath" AS "repositoryKey",p."remoteUrl",p."baseBranch",
    r."agentDefinition"#>>'{executionIdentity,workspaceId}' AS "frozenWorkspace",
    r."agentDefinition"#>>'{repositoryAdmission,workspaceId}' AS "admissionWorkspace",
    r."agentDefinition"#>>'{projectExecution,workspaceId}' AS "projectWorkspace",
    r."agentDefinition"#>>'{repositoryAdmission,remoteKey}' AS "frozenKey",
    r."agentDefinition"#>>'{projectExecution,repositoryKey}' AS "projectKey",
    r."agentDefinition"->'projectExecution' AS execution,
    COALESCE((r."agentDefinition"->'projectEnvironment'->>'threadScoped') = 'true', false) AS "threadScoped",
    r."agentDefinition"->'projectEnvironment'->'startupRepositories' AS "startupRepositories",
    ARRAY(SELECT DISTINCT publication."remoteKey" FROM run_publications publication
      WHERE publication."runId"=r.id AND publication."userId"=r."userId" AND publication."issueId"=r."issueId") AS "publicationKeys"
    FROM ${agentRuns} r LEFT JOIN device_repos p ON p.id=r."deviceRepoId" AND p."userId"=r."userId" AND p."deviceId"=r."deviceId"
    LEFT JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId"
    WHERE r.id=${runId} FOR SHARE OF r`))
  if (!row) return { status: 'denied' }
  if (row.issueId) {
    if (!await issueForUser({ id: actor.userId, [tokenWorkspace]: actor.workspaceId }, row.issueId, false,
      drizzle(client as unknown as Pool), { withoutBody: true })) return { status: 'denied' }
  } else if (row.ownerId !== actor.userId) return { status: 'denied' }
  const member = await workspace.query(`SELECT 1 FROM mikka_workspaces w JOIN mikka_workspace_members m ON m."workspaceId"=w.id
    WHERE w.id=$1 AND m."userId"=$2 AND m.status='active'`, [actor.workspaceId, actor.userId])
  if (!member.rowCount) return { status: 'denied' }
  if ([row.runWorkspace, row.frozenWorkspace, row.admissionWorkspace, row.projectWorkspace].some(value => value && value !== actor.workspaceId)) {
    return { status: 'denied' }
  }
  const repositories = resolveRunRepositories({
    deviceRepoId: row.runRepoId, remoteKey: row.repositoryKey, baseBranch: row.baseBranch,
    execution: row.execution, threadScoped: row.threadScoped, startupRepositories: row.startupRepositories,
  })
  if (row.runRepoId && row.runRepoId !== expectedRepoId && !repositories.some(repo => repo.repoId === expectedRepoId)) {
    return { status: 'denied' }
  }
  if (!row.deviceId || !row.repoId || !row.repositoryKey) return { status: 'unavailable' }
  const selected = findRunRepository(repositories, expectedRepoId)
  if (!selected || (!selected.isPrimary && !row.threadId)) return { status: 'denied' }
  const admittedKeys = new Set(repositories.map(repo => repo.repositoryKey))
  const publications = row.publicationKeys ?? []
  if (!historicalPrimaryValid(row, selected.isPrimary) || publications.some(key => !admittedKeys.has(key))) {
    return { status: 'denied' }
  }
  const workspaceId = row.frozenWorkspace ?? row.admissionWorkspace ?? row.projectWorkspace
  const hasPrimaryProvenance = Boolean(row.frozenKey ?? row.projectKey ?? (publications.includes(selected.repositoryKey) ? selected.repositoryKey : null))
  if (!workspaceId || (selected.isPrimary && !hasPrimaryProvenance)) {
    return { status: 'unavailable' }
  }
  if (!row.worktreePath && (row.status === 'queued' || row.status === 'preparing')) {
    return { status: 'unavailable' }
  }
  const locked = await client.query('SELECT 1 FROM device_repos p JOIN devices d ON d.id=p."deviceId" WHERE p.id=$1 AND d.id=$2 FOR SHARE OF p,d',
    [row.repoId, row.deviceId])
  if (!locked.rowCount) return { status: 'unavailable' }
  return { status: 'ready', row: { ...row, deviceId: row.deviceId, repoId: selected.repoId, repositoryKey: selected.repositoryKey }, workspaceId }
}

/** A stopped Run can be reviewed for the first time without an active daemon
 * token. Its original tenant and repository must still be provable from host
 * records; neither a current Task link nor a caller-selected repo can supply
 * missing provenance. A physically deleted, never-recorded repo stays absent. */
async function retainHistoricalBinding(
  client: PoolClient,
  workspace: PoolClient,
  actor: ReviewActor,
  runId: string,
  expectedRepoId: string,
  allowUnavailable = false,
): Promise<boolean> {
  const existing = await client.query('SELECT 1 FROM coding_workspace_bindings WHERE "runId"=$1 AND "repoId"=$2 AND "workspaceId"=$3',
    [runId, expectedRepoId, actor.workspaceId])
  if (existing.rowCount) return true
  const check = await inspectHistoricalBinding(client, workspace, actor, runId, expectedRepoId)
  if (check.status === 'unavailable' && allowUnavailable) return false
  if (check.status !== 'ready') throw denied()
  await client.query(`INSERT INTO coding_workspace_bindings ("runId","repoId","ownerId","workspaceId","repositoryKey")
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT ("runId","repoId") DO NOTHING`,
  [runId, check.row.repoId, check.row.ownerId, check.workspaceId, check.row.repositoryKey])
  return true
}

/** Review-specific state is built inside the shared final-authority lease. */
export async function withReviewTransaction<T>(database: Pool, membership: Pool, actor: ReviewActor,
  runId: string, repoId: string, work: (client: PoolClient, scope: ReviewScope, lease: WorkspaceAuthorityLease) => Promise<T>,
  options: WorkspaceAuthorityOptions & { historical?: boolean; existingBoardOnly?: boolean } = {}): Promise<T> {
  return withWorkspaceAuthority(database, membership, actor, runId, async (client, workspace, lease) => {
    if (options.live) await retainBinding(client, workspace, actor, options.live)
    else if (options.historical) await retainHistoricalBinding(client, workspace, actor, runId, repoId)
    const scope = await resolveReviewScope(client, workspace, actor, runId, repoId)
    if (options.existingBoardOnly) {
      const { rows: [board] } = await client.query<RetainedReviewBoard>('SELECT * FROM coding_workspace_review_boards WHERE id=$1 FOR SHARE', [scope.boardId])
      if (!board) throw denied()
      assertRetainedReviewBoard(scope, board)
    } else await client.query(`INSERT INTO coding_workspace_review_boards (id,"workspaceId","taskId","runId","repositoryKey")
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
    [scope.boardId, actor.workspaceId, scope.taskId, scope.taskId ? null : runId, scope.identity.repositoryKey])
    return work(client, scope, lease)
  }, options)
}

/** Same fail-closed authority lease as withReviewTransaction, returning null
 * only when the caller and credential are authorized but the Run has no
 * retained binding or frozen repository provenance yet. */
export async function withOptionalHistoricalReviewTransaction<T>(database: Pool, membership: Pool, actor: ReviewActor,
  runId: string, repoId: string, work: (client: PoolClient, scope: ReviewScope, lease: WorkspaceAuthorityLease) => Promise<T>,
  options: WorkspaceAuthorityOptions = {}): Promise<T | null> {
  return withWorkspaceAuthority(database, membership, actor, runId, async (client, workspace, lease) => {
    if (!await retainHistoricalBinding(client, workspace, actor, runId, repoId, true)) return null
    const scope = await resolveReviewScope(client, workspace, actor, runId, repoId)
    await client.query(`INSERT INTO coding_workspace_review_boards (id,"workspaceId","taskId","runId","repositoryKey")
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
    [scope.boardId, actor.workspaceId, scope.taskId, scope.taskId ? null : runId, scope.identity.repositoryKey])
    return work(client, scope, lease)
  }, options)
}

/** Fail-closed verification that an optional HTTP repositoryKey matches repoId
 * across bound, live, or unbound historical scopes without creating bindings. */
export async function assertRepositoryScopeKey(
  database: Pool,
  membership: Pool,
  actor: ReviewActor,
  runId: string,
  repoId: string,
  repositoryKey: string,
  signal?: AbortSignal,
): Promise<void> {
  const expectedKey = canonicalRepositoryKey(repositoryKey)
  let scope: ReviewScope | null = null
  try {
    scope = await resolveReviewScope(database, membership, actor, runId, repoId)
  } catch (error) {
    if (!(error instanceof CodingWorkspaceError) || error.code !== 'workspace_not_found') throw error
  }
  if (scope) {
    if (canonicalRepositoryKey(scope.identity.repositoryKey) !== expectedKey) throw denied()
    return
  }
  try {
    await resolveRunWorktree(database, membership, actor, runId, repoId, expectedKey)
    return
  } catch (error) {
    if (error instanceof CodingWorkspaceError && (error.code === 'workspace_machine_unavailable' || error.code === 'workspace_checkout_unavailable')) return
    if (!(error instanceof CodingWorkspaceError) || error.code !== 'workspace_not_found') throw error
  }
  await withWorkspaceAuthority(database, membership, actor, runId, async (client, workspace) => {
    const check = await inspectHistoricalBinding(client, workspace, actor, runId, repoId)
    if (check.status !== 'ready' || canonicalRepositoryKey(check.row.repositoryKey) !== expectedKey) throw denied()
  }, { signal })
}

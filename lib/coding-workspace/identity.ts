import 'server-only'
import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { CodingWorkspaceError, runWorktreeIdentity, type RunWorktreeIdentity } from '@mikka/protocol/coding-workspace'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns } from '../db/schema'
import { issueForUser } from '../issue-access'
import type { ProjectExecutionSnapshot } from '../project-resources/contracts'
import { pgStatement } from '../tenant-data/pg-statement'
import { tokenWorkspace } from '../tokens/principal'
import { canonicalRepositoryKey, findRunRepository, resolveRunRepositories } from './repositories'

export type WorkspaceQuery = Pick<Pool | PoolClient, 'query'>
export type WorkspaceActor = { userId: string; workspaceId: string }

/** The task VM can have a different repository row from its Bot runtime.
 * Discover it through the same authorization, never from a client guess. */
export async function discoverRunWorktree(
  database: WorkspaceQuery,
  membership: WorkspaceQuery,
  actor: WorkspaceActor,
  runId: string,
  selector?: { repoId?: string; repositoryKey?: string },
) {
  if (selector?.repoId) {
    return resolveRunWorktree(database, membership, actor, runId, selector.repoId, selector.repositoryKey)
  }
  const { rows: [run] } = await database.query<{
    deviceRepoId: string | null; remoteKey: string | null; baseBranch: string | null;
    execution: ProjectExecutionSnapshot | null; threadScoped: boolean; startupRepositories: unknown;
  }>(...pgStatement(sql`SELECT r."deviceRepoId",p."repoPath" AS "remoteKey",p."baseBranch",
    r."agentDefinition"->'projectExecution' AS execution,
    COALESCE((r."agentDefinition"->'projectEnvironment'->>'threadScoped') = 'true', false) AS "threadScoped",
    r."agentDefinition"->'projectEnvironment'->'startupRepositories' AS "startupRepositories"
    FROM ${agentRuns} r LEFT JOIN device_repos p ON p.id=r."deviceRepoId" AND p."userId"=r."userId" AND p."deviceId"=r."deviceId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId}`))
  if (!run?.deviceRepoId) throw new CodingWorkspaceError('workspace_not_found')
  if (selector?.repositoryKey) {
    const expectedKey = canonicalRepositoryKey(selector.repositoryKey)
    const repos = resolveRunRepositories(run)
    const match = repos.find(repo => repo.repositoryKey === expectedKey)
    if (!match) throw new CodingWorkspaceError('workspace_not_found')
    return resolveRunWorktree(database, membership, actor, runId, match.repoId, match.repositoryKey)
  }
  return resolveRunWorktree(database, membership, actor, runId, run.deviceRepoId)
}

type RunBinding = {
  id: string; userId: string; issueId: string | null; threadId: string | null;
  deviceId: string; deviceRepoId: string; deviceTokenId: string;
  worktreePath: string | null; remoteKey: string; remoteUrl: string | null; baseBranch: string | null;
  frozenKey: string | null; projectKey: string | null; frozenWorkspace: string | null;
  admissionWorkspace: string | null; projectWorkspace: string | null;
  execution: ProjectExecutionSnapshot | null; threadScoped: boolean; startupRepositories: unknown;
  publicationKeys: string[] | null;
  tokenWorkspace: string | null; machineWorkspace: string | null; machineState: string | null;
  kind: string; sandboxId: string | null; epoch: string | null; operationId: string | null;
  stopped: boolean; leaseValid: boolean; active: boolean;
}

// Both live reads and committed receipts require current membership and Task access.
export async function assertRunVisibility(database: WorkspaceQuery, membership: WorkspaceQuery, actor: WorkspaceActor, issueId: string | null) {
  const member = await membership.query(`SELECT 1 FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2 AND status='active'`, [actor.workspaceId, actor.userId])
  if (!member.rowCount) throw new CodingWorkspaceError('workspace_not_found')
  if (issueId && !await issueForUser({ id: actor.userId, [tokenWorkspace]: actor.workspaceId }, issueId, false,
    drizzle(database as Pool), { withoutBody: true })) throw new CodingWorkspaceError('workspace_not_found')
}

function primaryHostRowValid(row: RunBinding, isPrimary: boolean): boolean {
  if (isPrimary || row.remoteUrl !== null) {
    return repositoryBindingMatches(row.remoteKey, row.remoteUrl, { allowFile: true })
      && ![row.frozenKey, row.projectKey].some(key => key && key !== row.remoteKey)
  }
  return Boolean(row.threadId) && row.remoteKey === `thread:${row.threadId}` && !row.frozenKey && !row.projectKey
}

/** Live machine access is deliberately narrower than reading a shared task.
 * A member cannot turn visibility of another person's thread into filesystem
 * access on that person's private device or subscription VM. */
export async function resolveRunWorktree(
  database: WorkspaceQuery,
  membership: WorkspaceQuery,
  actor: WorkspaceActor,
  runId: string,
  repoId: string,
  repositoryKey?: string,
): Promise<{ identity: RunWorktreeIdentity; tokenId: string; deviceRepoId: string }> {
  const { rows: [row] } = await database.query<RunBinding>(...pgStatement(sql`SELECT r.id,r."userId",r."issueId",r.thread_id AS "threadId",
    r."deviceId",r."deviceRepoId",r."deviceTokenId",r."worktreePath",
    p."repoPath" AS "remoteKey",p."remoteUrl",p."baseBranch",
    r."agentDefinition"#>>'{repositoryAdmission,remoteKey}' AS "frozenKey",
    r."agentDefinition"#>>'{projectExecution,repositoryKey}' AS "projectKey",
    r."agentDefinition"#>>'{executionIdentity,workspaceId}' AS "frozenWorkspace",
    r."agentDefinition"#>>'{repositoryAdmission,workspaceId}' AS "admissionWorkspace",
    r."agentDefinition"#>>'{projectExecution,workspaceId}' AS "projectWorkspace",
    r."agentDefinition"->'projectExecution' AS execution,
    COALESCE((r."agentDefinition"->'projectEnvironment'->>'threadScoped') = 'true', false) AS "threadScoped",
    r."agentDefinition"->'projectEnvironment'->'startupRepositories' AS "startupRepositories",
    ARRAY(SELECT DISTINCT pub."remoteKey" FROM run_publications pub WHERE pub."runId"=r.id AND pub."userId"=r."userId") AS "publicationKeys",
    t."boundWorkspaceId" AS "tokenWorkspace",m."workspaceId" AS "machineWorkspace",m.state AS "machineState",d.kind,
    m."sandboxId",m.epoch::text,m."operationId",r."stopRequestedAt" IS NOT NULL AS stopped,
    r."leaseExpiresAt">clock_timestamp() AS "leaseValid",r.status IN ('preparing','running','waiting_input','finishing') AS active
    FROM ${agentRuns} r JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId" AND d."removedAt" IS NULL AND d.enabled
    JOIN device_repos p ON p.id=r."deviceRepoId" AND p."deviceId"=d.id AND p."userId"=r."userId"
    JOIN device_tokens t ON t.id=r."deviceTokenId" AND t."userId"=r."userId" AND t."revokedAt" IS NULL
      AND (t."expiresAt" IS NULL OR t."expiresAt">clock_timestamp()) AND (t."boundDeviceId" IS NULL OR t."boundDeviceId"=d.id)
    LEFT JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."deviceId"=r."deviceId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId}`))
  if (!row) throw new CodingWorkspaceError('workspace_not_found')
  // Current task links can move between workspaces. They cannot establish the
  // original tenant of an older checkout with no frozen execution evidence.
  const workspaceId = row.frozenWorkspace ?? row.machineWorkspace ?? row.tokenWorkspace ?? row.admissionWorkspace ?? row.projectWorkspace
  if (!workspaceId || workspaceId !== actor.workspaceId ||
    [row.frozenWorkspace, row.tokenWorkspace, row.machineWorkspace, row.admissionWorkspace, row.projectWorkspace].some(value => value && value !== workspaceId)) {
    throw new CodingWorkspaceError('workspace_not_found')
  }
  await assertRunVisibility(database, membership, actor, row.issueId)
  const repositories = resolveRunRepositories(row)
  const selected = findRunRepository(repositories, repoId, repositoryKey)
  if (!selected || (!selected.isPrimary && !row.threadId)) throw new CodingWorkspaceError('workspace_not_found')
  const admittedKeys = new Set(repositories.map(repo => repo.repositoryKey))
  if (!primaryHostRowValid(row, selected.isPrimary)
    || (row.publicationKeys ?? []).some(key => !admittedKeys.has(key))) {
    throw new CodingWorkspaceError('workspace_not_found')
  }
  if (row.stopped || (row.active && !row.leaseValid) || (row.kind === 'cloud' && (row.machineState !== 'running' || !row.sandboxId)))
    throw new CodingWorkspaceError('workspace_machine_unavailable')
  if (!row.worktreePath) throw new CodingWorkspaceError('workspace_checkout_unavailable')
  const bindingId = createHash('sha256').update(JSON.stringify([row.id, workspaceId, row.userId, row.deviceId, selected.repoId,
    row.deviceTokenId, selected.repositoryKey, row.worktreePath, row.sandboxId, row.epoch, row.operationId])).digest('hex')
  return {
    identity: runWorktreeIdentity.parse({ version: 1, runId, repoId: selected.repoId, workspaceId, ownerId: actor.userId,
      deviceId: row.deviceId, repositoryKey: selected.repositoryKey, bindingId }),
    tokenId: row.deviceTokenId,
    deviceRepoId: row.deviceRepoId,
  }
}

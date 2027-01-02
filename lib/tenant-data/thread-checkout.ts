import 'server-only'
import { sql } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { agentRuns, bots, deviceRepos, devices, threads } from '../db/schema'
import type { ProjectExecutionSnapshot } from '../project-resources/contracts'
import { pgStatement } from './pg-statement'

type Query = Pick<PoolClient, 'query'>

const conflictingRunSql = () => sql`EXISTS (
  SELECT 1 FROM ${agentRuns} r
  WHERE r.thread_id = c.thread_id AND r."userId" = c.owner_id
    AND (
      r."deviceId" IS DISTINCT FROM c.device_id
      OR r."worktreePath" IS NOT NULL
      OR r."sessionId" IS NOT NULL
      OR r."finishedAt" IS NOT NULL
      OR r.status NOT IN ('queued', 'preparing')
    )
)`

export type PendingCheckoutCandidateRow = {
  attemptId: string
  threadId: string
  environmentId: string
  repositories: unknown
  threadLive: boolean
  hasConflictingRun: boolean
}

export async function readPendingCheckoutWorkspaces(
  client: Query,
  actor: { ownerId: string; deviceId: string },
) {
  const { rows } = await client.query<{ workspaceId: string }>(...pgStatement(sql`
    SELECT c.workspace_id AS "workspaceId"
    FROM thread_checkout_attempts c
    JOIN ${devices} d ON d.id=c.device_id AND d."ownerId"=c.owner_id
      AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
    WHERE c.owner_id=${actor.ownerId} AND c.device_id=${actor.deviceId} AND c.state='pending'
    GROUP BY c.workspace_id
    ORDER BY MIN(c.created_at), c.workspace_id`))
  return rows
}

export async function readPendingCheckoutCandidates(
  client: Query,
  scope: { ownerId: string; deviceId: string; workspaceId: string },
) {
  const { rows } = await client.query<PendingCheckoutCandidateRow>(...pgStatement(sql`
    SELECT c.attempt_id AS "attemptId", c.thread_id AS "threadId",
      c.environment_id AS "environmentId", c.repositories,
      (t.id IS NOT NULL AND t.archived_at IS NULL AND t.kind='work'
        AND t.owner_id=c.owner_id AND t.workspace_id=c.workspace_id
        AND t.bot_id=c.bot_id AND t.environment_id=c.environment_id
        AND b.id IS NOT NULL AND b."archivedAt" IS NULL
        AND b."ownerId"=c.owner_id AND b."workspaceId"=c.workspace_id
        AND b."environmentId"=c.environment_id) AS "threadLive",
      ${conflictingRunSql()} AS "hasConflictingRun"
    FROM thread_checkout_attempts c
    JOIN ${devices} d ON d.id=c.device_id AND d."ownerId"=c.owner_id
      AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
    LEFT JOIN ${threads} t ON t.id=c.thread_id
    LEFT JOIN ${bots} b ON b.id=c.bot_id
    WHERE c.owner_id=${scope.ownerId} AND c.device_id=${scope.deviceId}
      AND c.workspace_id=${scope.workspaceId} AND c.state='pending'
    ORDER BY c.created_at ASC, c.attempt_id ASC
    LIMIT 50`))
  return rows
}

export async function readAuthorizedCheckoutAttempt(
  client: Query,
  scope: { ownerId: string; deviceId: string; attemptId: string; workspaceId: string },
) {
  const { rows: [row] } = await client.query<{ environmentId: string; repositories: unknown }>(...pgStatement(sql`
    SELECT c.environment_id AS "environmentId", c.repositories
    FROM thread_checkout_attempts c
    JOIN ${devices} d ON d.id=c.device_id AND d."ownerId"=c.owner_id
      AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
    JOIN ${threads} t ON t.id=c.thread_id AND t.owner_id=c.owner_id
      AND t.workspace_id=c.workspace_id AND t.bot_id=c.bot_id
      AND t.environment_id=c.environment_id AND t.kind='work' AND t.archived_at IS NULL
    JOIN ${bots} b ON b.id=c.bot_id AND b."ownerId"=c.owner_id
      AND b."workspaceId"=c.workspace_id AND b."environmentId"=c.environment_id
      AND b."archivedAt" IS NULL
    WHERE c.attempt_id=${scope.attemptId} AND c.device_id=${scope.deviceId}
      AND c.owner_id=${scope.ownerId} AND c.workspace_id=${scope.workspaceId}
      AND c.state='pending' AND NOT ${conflictingRunSql()}`))
  return row
}

export type ThreadRunFilesRecord = {
  deviceRepoId: string | null
  threadId: string | null
  remoteKey: string | null
  baseBranch: string | null
  worktreePath: string | null
  filesChanged: unknown
  repositoryChanges: unknown
  knownIssues: string[] | null
  execution: ProjectExecutionSnapshot | null
  threadScoped: boolean
  startupRepositories: unknown
}

export async function readThreadRunFilesRecord(
  dbPool: Pool,
  actor: { userId: string; workspaceId: string },
  runId: string,
) {
  const { rows: [row] } = await dbPool.query<ThreadRunFilesRecord>(...pgStatement(sql`
    SELECT r."deviceRepoId", r.thread_id AS "threadId", p."repoPath" AS "remoteKey",
      COALESCE(r."baseBranch", p."baseBranch") AS "baseBranch", r."worktreePath",
      r.report->'filesChanged' AS "filesChanged",
      r.report->'repositoryChanges' AS "repositoryChanges", r.report->'knownIssues' AS "knownIssues",
      r."agentDefinition"->'projectExecution' AS execution,
      COALESCE((r."agentDefinition"->'projectEnvironment'->>'threadScoped') = 'true', false) AS "threadScoped",
      r."agentDefinition"->'projectEnvironment'->'startupRepositories' AS "startupRepositories"
    FROM ${agentRuns} r
    LEFT JOIN ${deviceRepos} p ON p.id=r."deviceRepoId" AND p."userId"=r."userId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId}`))
  return row
}

export async function settlePendingThreadCheckout(
  dbPool: Pool,
  params: { attemptId: string; deviceId: string; ownerId: string; state: 'ready' | 'failed' },
) {
  const { rows: [result] } = await dbPool.query<{ updated: boolean; hasMorePending: boolean }>(...pgStatement(sql`
    WITH settled AS (
      UPDATE thread_checkout_attempts
      SET state=${params.state}, settled_at=clock_timestamp()
      WHERE attempt_id=${params.attemptId} AND device_id=${params.deviceId}
        AND owner_id=${params.ownerId} AND state='pending'
        AND EXISTS (
          SELECT 1 FROM ${devices} d
          WHERE d.id=thread_checkout_attempts.device_id AND d."ownerId"=thread_checkout_attempts.owner_id
            AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
        )
      RETURNING attempt_id
    )
    SELECT
      EXISTS (SELECT 1 FROM settled) AS updated,
      EXISTS (
        SELECT 1 FROM thread_checkout_attempts c
        JOIN ${devices} d ON d.id=c.device_id AND d."ownerId"=c.owner_id
          AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
        WHERE c.device_id=${params.deviceId} AND c.owner_id=${params.ownerId}
          AND c.state='pending' AND c.attempt_id<>${params.attemptId}
      ) AS "hasMorePending"`))
  return { updated: Boolean(result?.updated), hasMorePending: Boolean(result?.hasMorePending) }
}

export type DeviceRunTokenScope = Pick<
  typeof agentRuns.$inferSelect,
  'id' | 'userId' | 'workspaceId' | 'issueId' | 'deviceId' | 'deviceRepoId' | 'agentId' | 'botId' | 'baseBranch' | 'agentDefinition'
>

export async function readDeviceRunScopeForToken(
  dbPool: Pool,
  params: { runId: string; userId: string; deviceId: string },
) {
  const { rows: [run] } = await dbPool.query<DeviceRunTokenScope>(...pgStatement(sql`
    SELECT id,"userId","workspaceId","issueId","deviceId","deviceRepoId","agentId","botId","baseBranch","agentDefinition"
    FROM ${agentRuns}
    WHERE id=${params.runId} AND "userId"=${params.userId} AND "deviceId"=${params.deviceId}`))
  return run
}

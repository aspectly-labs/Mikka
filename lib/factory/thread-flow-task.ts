import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { agentRuns, bots, threads } from '../db/schema';
import { visibleDirectAttempt } from '../tenant-data/thread-bindings';
import { resumeWorker } from './blueprint-authority';
import { verifiedDelegation } from './foreman-decision';
import { FactoryError, isFactoryStage } from './contract';
import { factoryChanged } from '../live/factory';
import type { FactoryTask, FactoryTaskRecord, ThreadFactoryTask } from './store';

const dialect = new PgDialect();

/** Validates owner, Bot match, active workspace membership, and unarchived thread/Bot rows for thread-only flow reads. */
async function readOwnedThreadFlowTask(
  tx: PoolClient,
  userId: string,
  botId: string | null,
  task: ThreadFactoryTask,
): Promise<ThreadFactoryTask> {
  if (!task.workspaceId || task.botId !== botId) throw new FactoryError('factoryNotFound');
  const { factoryWorkspaceReader } = await import('./workspace-reader');
  const { activeTaskWorkspaces } = await import('../task-workspace');
  const reader = await factoryWorkspaceReader(userId);
  const workspaces = await activeTaskWorkspaces(reader, task.workspaceId, tx);
  if (!workspaces.some(workspace => workspace.id === task.workspaceId)) {
    throw new FactoryError('factoryNotFound');
  }
  const query = dialect.sqlToQuery(sql`SELECT 1 FROM ${threads} th
     WHERE th.id = ${task.threadId} AND th.owner_id = ${userId} AND th.workspace_id = ${task.workspaceId}
       AND th.kind='work' AND th.issue_id IS NULL
       ${task.reason === 'direct_turn' ? sql`AND ${visibleDirectAttempt(userId, task.workspaceId, task)}` : sql``}
       AND th.archived_at IS NULL AND th.bot_id IS NOT DISTINCT FROM ${task.botId}::uuid
       AND (${task.botId}::uuid IS NULL OR EXISTS (
         SELECT 1 FROM ${bots} b
         WHERE b.id = ${task.botId} AND b."ownerId" = ${userId} AND b."workspaceId" = ${task.workspaceId} AND b."archivedAt" IS NULL
       ))`);
  const { rows } = await tx.query(query.sql, query.params);
  if (rows.length !== 1) throw new FactoryError('factoryNotFound');
  return task;
}

/** Single-query read-only flow loader: delegates issue-bound rows with prefetched data, validates thread-only rows fail-closed. */
export async function readFlowTaskRecord(
  tx: PoolClient,
  userId: string,
  botId: string | null,
  taskId: string,
  authorizeIssueTask: (task: FactoryTaskRecord) => Promise<FactoryTask>,
): Promise<FactoryTaskRecord> {
  if (!z.uuid().safeParse(taskId).success) throw new FactoryError('factoryInvalid');
  const { rows: [task] } = await tx.query<FactoryTaskRecord>(
    'SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2',
    [taskId, userId],
  );
  if (!task || !isFactoryStage(task.stage)) throw new FactoryError('factoryNotFound');
  if (task.issueId !== null) return authorizeIssueTask(task);
  if (!task.threadId) throw new FactoryError('factoryNotFound');
  return readOwnedThreadFlowTask(tx, userId, botId, { ...task, threadId: task.threadId });
}

type BoundThreadTask = ThreadFactoryTask & { sourceAttemptId: string };

/** Adopts a host-created provider continuation for a thread-only task without entering issue-bound store transitions. */
export async function adoptThreadProviderContinuation(
  tx: PoolClient,
  bound: BoundThreadTask,
  sourceRunId: string,
  retryRunId: string,
): Promise<void> {
  if (bound.stage !== 'execute' || bound.reason !== 'direct_turn') {
    throw new FactoryError('factoryTransition');
  }
  if (bound.status !== 'running' || bound.attemptId !== bound.sourceAttemptId) {
    throw new FactoryError('factoryStale');
  }
  const runsQuery = dialect.sqlToQuery(sql`SELECT id, "workspaceId", "botId", "issueId", thread_id AS "threadId", "retryOf", "sessionId",
            status, "stopReason", error, "stopRequestedAt"
     FROM ${agentRuns}
     WHERE id = ANY(${sql.param([sourceRunId, retryRunId])}::uuid[]) AND "userId" = ${bound.userId}
     ORDER BY id
     FOR UPDATE`);
  const { rows: runs } = await tx.query<{
    id: string; workspaceId: string | null; botId: string | null; issueId: string | null;
    threadId: string | null; retryOf: string | null; sessionId: string | null; status: string;
    stopReason: string | null; error: string | null; stopRequestedAt: Date | null;
  }>(runsQuery.sql, runsQuery.params);
  const prior = runs.find(row => row.id === sourceRunId);
  const retry = runs.find(row => row.id === retryRunId);
  if (
    !prior || !retry ||
    prior.issueId !== null || retry.issueId !== null ||
    prior.threadId !== bound.threadId || retry.threadId !== bound.threadId ||
    !bound.workspaceId || prior.workspaceId !== bound.workspaceId || retry.workspaceId !== bound.workspaceId ||
    prior.botId !== bound.botId || retry.botId !== bound.botId ||
    prior.stopRequestedAt || retry.stopRequestedAt ||
    prior.stopReason !== 'provider_failure' || prior.status !== 'failed' ||
    retry.retryOf !== prior.id || retry.status !== 'queued'
  ) {
    throw new FactoryError('factoryRunMismatch');
  }
  const {rows:[source]} = await tx.query(`SELECT output->>'foremanEventId' AS "foremanEventId",
      output->'delegation' AS delegation, output->'blueprint' AS blueprint
    FROM factory_attempts WHERE id=$1 AND "taskId"=$2 AND stage=$3 AND "runId"=$4 AND status='running' FOR UPDATE`,
    [bound.sourceAttemptId, bound.id, bound.stage, sourceRunId]);
  const delegation = verifiedDelegation(source?.delegation);
  if (delegation.stage !== bound.stage || !z.uuid().safeParse(source.foremanEventId).success)
    throw new FactoryError('factoryTransition');
  const output = { foremanEventId:source.foremanEventId, delegation, blueprint:resumeWorker(bound.stage,source.blueprint) };
  const reason = 'Continue with the next preferred model after the provider failed';
  const nextAttemptId = randomUUID();
  const nextCandidateId = bound.stage === 'execute' ? null : bound.candidateId;
  await tx.query(
    `UPDATE factory_attempts
     SET status = 'failed',
         reason = $2,
         "sessionId" = $3,
         output = COALESCE(output, '{}'::jsonb) || '{"recovery":"provider_failure"}'::jsonb,
         "finishedAt" = clock_timestamp()
     WHERE id = $1 AND "taskId" = $4`,
    [bound.sourceAttemptId, String(prior.error ?? 'Model provider failed').slice(0, 4000), prior.sessionId, bound.id],
  );
  await tx.query(
    `INSERT INTO factory_attempts (id, "taskId", stage, ordinal, position, status, "candidateId", "runId", "sessionId", reason, output)
     SELECT $1, $2, $3,
            coalesce(max(ordinal) FILTER (WHERE stage = $3), 0) + 1,
            coalesce(max(position), 0) + 1,
            'running', $4, $5, $6, $7, $8::jsonb
     FROM factory_attempts WHERE "taskId" = $2`,
    [nextAttemptId, bound.id, bound.stage, nextCandidateId, retry.id, retry.sessionId, reason, JSON.stringify(output)],
  );
  await tx.query(
    `UPDATE factory_tasks
     SET "attemptId" = $2,
         "candidateId" = $3,
         revision = revision + 1,
         reason = 'direct_turn',
         "updatedAt" = now()
     WHERE id = $1`,
    [bound.id, nextAttemptId, nextCandidateId],
  );
  await factoryChanged(tx, { id: bound.id, userId: bound.userId, issueId: null });
}

import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { FactoryError } from './contract';
import { factoryChanged } from '../live/factory';
import type { ThreadFactoryTask } from './store';

/** Validates owner, Bot match, active workspace membership, and unarchived thread/Bot rows for thread-only flow reads. */
export async function readOwnedThreadFlowTask(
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
  const { rows } = await tx.query(
    `SELECT 1 FROM threads th
     WHERE th.id = $1 AND th.owner_id = $2 AND th.workspace_id = $3
       AND th.archived_at IS NULL AND th.bot_id IS NOT DISTINCT FROM $4::uuid
       AND ($4::uuid IS NULL OR EXISTS (
         SELECT 1 FROM bots b
         WHERE b.id = $4 AND b."ownerId" = $2 AND b."workspaceId" = $3 AND b."archivedAt" IS NULL
       ))`,
    [task.threadId, userId, task.workspaceId, task.botId],
  );
  if (rows.length !== 1) throw new FactoryError('factoryNotFound');
  return task;
}

type BoundThreadTask = ThreadFactoryTask & { sourceAttemptId: string };

/** Adopts a host-created provider continuation for a thread-only task without entering issue-bound store transitions. */
export async function adoptThreadProviderContinuation(
  tx: PoolClient,
  bound: BoundThreadTask,
  sourceRunId: string,
  retryRunId: string,
): Promise<void> {
  if (bound.status !== 'running' || bound.attemptId !== bound.sourceAttemptId) {
    throw new FactoryError('factoryStale');
  }
  const { rows: runs } = await tx.query<{
    id: string; workspaceId: string | null; issueId: string | null; threadId: string | null;
    retryOf: string | null; sessionId: string | null; status: string; stopReason: string | null;
    error: string | null; stopRequestedAt: Date | null;
  }>(
    `SELECT id, "workspaceId", "issueId", thread_id AS "threadId", "retryOf", "sessionId",
            status, "stopReason", error, "stopRequestedAt"
     FROM agent_runs
     WHERE id = ANY($1::uuid[]) AND "userId" = $2
     FOR UPDATE`,
    [[sourceRunId, retryRunId], bound.userId],
  );
  const prior = runs.find(row => row.id === sourceRunId);
  const retry = runs.find(row => row.id === retryRunId);
  if (
    !prior || !retry ||
    prior.issueId !== null || retry.issueId !== null ||
    prior.threadId !== bound.threadId || retry.threadId !== bound.threadId ||
    !bound.workspaceId || prior.workspaceId !== bound.workspaceId || retry.workspaceId !== bound.workspaceId ||
    prior.stopReason !== 'provider_failure' || prior.status !== 'failed' ||
    retry.retryOf !== prior.id || retry.stopRequestedAt
  ) {
    throw new FactoryError('factoryRunMismatch');
  }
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
    [nextAttemptId, bound.id, bound.stage, nextCandidateId, retry.id, retry.sessionId, reason,
      JSON.stringify(bound.sourceEventId ? { requestEpoch: bound.sourceEventId } : {})],
  );
  await tx.query(
    `UPDATE factory_tasks
     SET "attemptId" = $2,
         "candidateId" = $3,
         revision = revision + 1,
         reason = $4,
         "updatedAt" = now()
     WHERE id = $1`,
    [bound.id, nextAttemptId, nextCandidateId, reason],
  );
  await factoryChanged(tx, { id: bound.id, userId: bound.userId, issueId: null });
}

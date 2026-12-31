import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { bots, threads } from '../db/schema';
import { visibleDirectAttempt } from '../tenant-data/thread-bindings';
import { FactoryError, isFactoryStage } from './contract';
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

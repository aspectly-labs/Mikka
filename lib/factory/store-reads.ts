import type { JSONContent } from '@tiptap/core';
import { sql } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import { escapeLiteral, type PoolClient } from 'pg';
import { withDatabaseClient } from '../db';
import { agentRuns, bots, factoryAttempts, factoryEvents, issues } from '../db/schema';
import { readIssueMetadata } from '../issue-metadata';
import { secretMaskerFor } from '../secrets/runtime';
import { pgStatement } from '../tenant-data/pg-statement';
import { skillTarget } from './approval-contract';
import { checkStartForRecovery } from './check-start-recovery';
import { completedRunForRecovery } from './completion-recovery';
import { isFactoryStage } from './contract';
import { factoryEventId } from './event-id';
import { activeOrReportedReview } from './flow';
import { maskFactoryNote } from './note-mask';
import { factoryStagesSql, readFactoryFlowStates } from './public-flow';
import { publicFactoryTaskSummary, type FactoryPublicTaskSummary } from './public-task';
import { factoryScopeAllows, type FactoryIssueScope } from './scope';
import {
  answering,
  evidenceRefusalCodeSchema,
  fail,
  isSelectResult,
  publicationSummary,
  uuid,
  type FactoryAttempt,
  type FactoryAuthorize,
  type FactoryCandidate,
  type FactoryLockedIssue,
  type FactoryPublicationSummary,
  type FactorySnapshot,
  type FactoryTask,
  type FactoryTaskRecord,
  type FactoryTaskSummary,
  type RecoveryHint,
  type StoreCore,
} from './store-types';
import { factoryTaskDetail, type FactoryTaskDetail } from './task-detail';

export async function allowedSource(
  tx: PoolClient,
  userId: string,
  eventId: string,
  { issueId, botId }: Pick<FactoryTask, 'issueId' | 'botId'>,
  { lock = true, withPayload, clarification }: { lock?: boolean; withPayload?: boolean; clarification?: FactoryTask },
) {
  // Keep the source pinned through the write.
  const columns = withPayload ? sql`e.id,e.payload` : sql`e.id`;
  const clarifyClause = clarification
    ? sql`AND e.id<>${clarification.sourceEventId} AND e."createdAt">=(SELECT "createdAt" FROM coordinator_events WHERE id=${clarification.sourceEventId})
      AND NOT EXISTS (
        SELECT 1 FROM ${factoryEvents} f WHERE f."taskId"=${clarification.id}
          AND f.result#>>'{task,attemptId}'=${clarification.attemptId} AND f.request#>>'{change,action}'='resolve'
          AND lower(f.request#>>'{change,sourceEventId}')=e.id::text
      )`
    : sql``;
  const lockClause = lock && botId === null ? sql`FOR SHARE OF e` : sql``;
  const { rows } = await tx.query(...pgStatement(sql`SELECT ${columns} FROM coordinator_events e
    WHERE e.id=${eventId} AND e."userId"=${userId} AND e.kind='user_message' AND e."botId" IS NOT DISTINCT FROM ${botId}::uuid
      AND (e."issueId" IS NULL OR e."issueId"=${issueId})
      AND (${botId}::uuid IS NULL OR EXISTS (SELECT 1 FROM ${bots} b WHERE b.id=${botId} AND b."ownerId"=${userId}))
      ${clarifyClause}
      ${lockClause}`));
  return rows.length === 1 ? rows[0] : undefined;
}

export async function lockedIssue(tx: PoolClient, issueId: string, forUpdate = false) {
  // Answer completion takes task -> issue -> run before checking successors.
  // Other paths keep a snapshot so sibling writes never upgrade shared locks.
  const lockClause = forUpdate ? sql`FOR UPDATE` : sql``;
  const { rows: [issue] } = await tx.query<FactoryIssueScope>(
    ...pgStatement(sql`SELECT "userId",scope,"scopeVersion","workspaceId","ownershipState" FROM ${issues} WHERE id=${issueId} ${lockClause}`),
  );
  return issue;
}

/** lock=false is the read-only variant for GETs: same ownership/scope checks, no row locks. */
export async function ownedTask(
  tx: PoolClient,
  authorize: FactoryAuthorize,
  botId: string | null,
  userId: string,
  taskId: string,
  lock = true,
  readScope: 'bot' | 'user' = 'bot',
  prefetched?: FactoryTaskRecord,
): Promise<FactoryTask> {
  uuid(taskId);
  const task = !lock && prefetched ? prefetched : (await tx.query<FactoryTaskRecord>(
    lock ? 'SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2 FOR UPDATE' : 'SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2',
    [taskId, userId],
  )).rows[0];
  if (!task || !isFactoryStage(task.stage) || !task.issueId || !task.sourceEventId) fail('factoryNotFound');
  const issueTask = task as FactoryTask;
  const issue = await lockedIssue(tx, issueTask.issueId, lock && answering(issueTask));
  if ((issueTask.botId !== botId && (lock || readScope === 'bot')) || !factoryScopeAllows(issueTask, issue)
    || !(await authorize(userId, issueTask.issueId, tx)) || !(await allowedSource(tx, userId, issueTask.sourceEventId, issueTask, { lock })))
    fail('factoryNotFound');
  return issueTask;
}

export async function readTaskSnapshot(tx: PoolClient, task: FactoryTask): Promise<FactorySnapshot> {
  // Keep both SELECT statements and native pg types in one round trip.
  const taskId = escapeLiteral(task.id);
  const result: unknown = await tx.query(`SELECT * FROM factory_attempts WHERE "taskId"=${taskId} AND stage IN (${factoryStagesSql}) ORDER BY position;
    SELECT * FROM factory_candidates WHERE "taskId"=${taskId} ORDER BY "createdAt"`);
  if (!Array.isArray(result) || result.length !== 2 || !result.every(isSelectResult)) throw new TypeError('Invalid Factory snapshot');
  const attempts = result[0].rows as FactoryAttempt[];
  const candidates = result[1].rows as FactoryCandidate[];
  const current = attempts.find(attempt => attempt.id === task.attemptId);
  const refusal = task.status === 'blocked' ? evidenceRefusalCodeSchema.safeParse(current?.output?.handoffEvidence ?? current?.output?.evidenceGate) : null;
  // Return the same JSON representation on the first call and durable replay.
  return JSON.parse(
    JSON.stringify({ contractVersion: 1, task, attempts, candidates, ...(refusal?.success ? { refusal: refusal.data } : {}) }),
  ) as FactorySnapshot;
}

/** Read-only hint for ordinary Owner retry, never a new execution grant.
 * The no-run observation is distinct from recovery of a frozen failed Run. */
async function readCheckDispatchRecovery(tx: PoolClient, value: FactorySnapshot) {
  const { task, attempts, candidates } = value;
  const attempt = attempts.find(row => row.id === task.attemptId);
  if (task.status !== 'blocked' || task.stage !== 'review' || !task.candidateId ||
      !attempt || attempt.taskId !== task.id || attempt.stage !== task.stage || attempt.status !== 'blocked' ||
      attempt.candidateId !== task.candidateId || attempt.runId !== null || attempt.sessionId !== null ||
      attempt.output?.requestEpoch !== task.sourceEventId || attempt.evidence.length !== 0 ||
      !isDeepStrictEqual(attempt.output.dispatch, { code: 'agentProfileDecisionUnavailable' }) ||
      !candidates.some(candidate => candidate.id === task.candidateId && candidate.taskId === task.id)) return undefined;
  const { rows: [observation] } = await tx.query('SELECT request,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2',
    [task.id, factoryEventId('check-dispatch-decision-unavailable', task.attemptId)]);
  const change = observation?.request?.change;
  const recorded = observation?.result?.task;
  if (change?.action !== 'finish' || change.status !== 'blocked' || !isDeepStrictEqual(change.evidence, []) ||
      !isDeepStrictEqual(change.output, { dispatch: { code: 'agentProfileDecisionUnavailable' } }) ||
      !recorded || (['id', 'userId', 'botId', 'issueId', 'sourceEventId', 'stage', 'status', 'revision', 'attemptId', 'candidateId'] as const)
        .some(key => recorded[key] !== task[key])) return undefined;
  if (task.stage === 'review' && await activeOrReportedReview(tx, task)) return undefined;
  const { rows: [blocked] } = await tx.query(...pgStatement(sql`SELECT
    EXISTS(SELECT 1 FROM factory_questions WHERE "taskId"=${task.id} AND status NOT IN ('resolved','cancelled','expired','superseded')) AS question,
    EXISTS(SELECT 1 FROM ${factoryAttempts} a JOIN ${agentRuns} r ON r.id=a."runId"
      WHERE a."taskId"=${task.id} AND r.status NOT IN ('succeeded','completed','failed','stopped','cancelled')) AS active`));
  if (blocked.question || blocked.active) return undefined;
  return { binding: { taskId: task.id, revision: task.revision } };
}

export async function readEventReplay(tx: PoolClient, task: FactoryTask, eventId: string, input: object, owner?: 'retry') {
  // Ordinary receipts may have legacy display fields in binding. A recovery
  // receipt binds the exact Owner input and the original request epoch.
  const { rows: [event] } = await tx.query<{
    result: FactorySnapshot; same: boolean; kind: string | null; epoch: string | null;
  }>(`SELECT result, request->>'kind' AS kind,
      request->>'sourceEventId' AS epoch,
      CASE WHEN $4::boolean AND request->>'kind' IS NOT NULL THEN request->'input'=$3::jsonb
      WHEN request ? 'binding' AND $3::jsonb ? 'binding'
        THEN (request-'binding')=($3::jsonb-'binding')
          AND request->'binding'->>'taskId'=$3::jsonb->'binding'->>'taskId'
          AND request->'binding'->>'revision'=$3::jsonb->'binding'->>'revision'
      ELSE request=$3::jsonb END AS same
      FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2`,
    [task.id, eventId, JSON.stringify(input), Boolean(owner)]);
  if (!event) return;
  if (!event.same) fail('factoryReplayMismatch');
  if (owner === 'retry' && event.kind !== null) {
    if (!['owner_check_start_recovery', 'owner_check_submission_recovery', 'owner_completion_recovery'].includes(event.kind))
      fail('factoryReplayMismatch');
    if (event.epoch !== task.sourceEventId) fail('factoryStale');
  } else if ('binding' in input && event.result.task.sourceEventId !== task.sourceEventId) fail('factoryStale');
  return event.result;
}

type IssueList<T> = { contractVersion: 1; issueId: string; tasks: T[] };

export async function listIssueTasks(
  core: Pick<StoreCore, 'transaction' | 'authorize' | 'botId'>,
  userId: string,
  issueId: string,
  anyBot: boolean,
  publicFlow: false,
): Promise<IssueList<FactoryTaskSummary>>;
export async function listIssueTasks(
  core: Pick<StoreCore, 'transaction' | 'authorize' | 'botId'>,
  userId: string,
  issueId: string,
  anyBot: boolean,
  publicFlow: true,
): Promise<IssueList<FactoryPublicTaskSummary>>;
export async function listIssueTasks(
  core: Pick<StoreCore, 'transaction' | 'authorize' | 'botId'>,
  userId: string,
  issueId: string,
  anyBot: boolean,
  publicFlow: boolean,
): Promise<IssueList<FactoryTaskSummary | FactoryPublicTaskSummary>> {
  uuid(issueId);
  return core.transaction(async tx => {
    if (publicFlow) await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    const { rows: [issue] } = await tx.query<FactoryLockedIssue & { content: JSONContent }>(
      ...pgStatement(sql`SELECT id,"userId",scope,"scopeVersion","workspaceId","ownershipState",
        jsonb_build_object('type','doc','attrs',content->'attrs') AS content,
        coalesce(content->'attrs'->'mikka',content->'attrs'->'orvilo')->>'deletedAt' IS NOT NULL AS deleted
        FROM ${issues} WHERE id=${issueId}`),
    );
    // Preserve both halves of issueForUser's deletion check, including a
    // JSON-null mikka key whose legacy orvilo metadata still has a tombstone.
    if (issue) issue.deleted ||= Boolean(readIssueMetadata(issue.content).deletedAt);
    if (!issue || !(await core.authorize(userId, issueId, tx, issue))) fail('factoryNotFound');
    // The newest 50 count every task of the issue; the issue's current scope then decides which are listed.
    const { rows } = await tx.query<FactoryTask & {
      isSkillCandidate: boolean;
      candidateRunId: string | null;
      candidateSha: string | null;
      publication: FactoryPublicationSummary | null;
    }>(
      `SELECT t.*, c."runId" AS "candidateRunId", c.sha AS "candidateSha",
          (SELECT json_build_object('id',p.id,'approvalId',p."approvalId",'status',p.status,'action',p.action,
                    'target',p.target,'createdAt',p."createdAt",'finishedAt',p."finishedAt")
             FROM factory_publications p WHERE p."taskId"=t.id AND p."candidateId"=t."candidateId"
              AND p.action=$5 AND p.target=$6 AND p.status='succeeded' AND p."finishedAt" IS NOT NULL) AS publication,
          EXISTS (SELECT 1 FROM improvement_skill_candidates s WHERE s."factoryTaskId"=t.id AND s."candidateId"=t."candidateId"
                   AND s."userId"=t."userId") AS "isSkillCandidate"
         FROM factory_tasks t
         LEFT JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id
        WHERE t."userId"=$1 AND t."issueId"=$2 AND ($4::boolean OR (t."botId" IS NOT DISTINCT FROM $3::uuid
          AND t."workspaceId"=$7))
        ORDER BY t."updatedAt" DESC,t.id DESC LIMIT 50`,
      [userId, issueId, core.botId, anyBot, skillTarget.shape.action.value, skillTarget.shape.target.value, issue.workspaceId],
    );
    const listed = rows.filter(row => isFactoryStage(row.stage) && factoryScopeAllows(row, issue));
    // Each task's source message, from its own Bot's chat (or the unscoped chat), in one read.
    const sourceIds = [...new Set(listed.flatMap(row => row.sourceEventId ? [row.sourceEventId] : []))];
    const sources = sourceIds.length
      ? (await tx.query<{ id: string; botId: string | null }>(
        ...pgStatement(sql`SELECT e.id,e."botId" FROM coordinator_events e WHERE e.id=ANY(${sql.param(sourceIds)}::uuid[]) AND e."userId"=${userId} AND e.kind='user_message' AND (e."issueId" IS NULL OR e."issueId"=${issueId}) AND (e."botId" IS NULL OR EXISTS (SELECT 1 FROM ${bots} b WHERE b.id=e."botId" AND b."ownerId"=${userId}))`),
      )).rows
      : [];
    const authorized = listed.filter(row => sources.some(source => source.id === row.sourceEventId && source.botId === (row.botId ?? null)));
    const states = await readFactoryFlowStates(tx, publicFlow ? authorized : []);
    // One issue is one tenant, so the masker is resolved once for the whole
    // list. It runs on the connection this transaction already holds: the
    // masker reads through the global pool, and a second checkout while this
    // transaction waits would starve a small pool.
    // The issue's own tenant, not the first task's: the list is scoped to it
    // by `factoryScopeAllows` above, and reading it from the row we already locked needs
    // no assumption about which task happens to be first.
    const mask = publicFlow
      ? await withDatabaseClient(tx, () => secretMaskerFor({ workspaceId: issue.workspaceId, ownerId: userId }))
      : undefined;
    const tasks: (FactoryTaskSummary | FactoryPublicTaskSummary)[] = [];
    for (const row of authorized) {
      if (publicFlow) {
        const state = states.get(row.id);
        if (!state) fail('factoryNotFound');
        tasks.push(publicFactoryTaskSummary(row, state, row, mask));
        continue;
      }
      const { id, issueId: rowIssueId, stage, status, revision, attemptId, candidateId, reason, isSkillCandidate, candidateRunId, candidateSha, publication } = row;
      const completionRecovery = await completedRunForRecovery(tx, row) ? { binding: { taskId: id, revision } } : undefined;
      tasks.push({ id, issueId: rowIssueId, stage, status, revision, attemptId, candidateId, reason: maskFactoryNote(reason, mask), isSkillCandidate, candidateRunId, candidateSha: candidateSha ?? null, publication: publicationSummary(publication), ...(completionRecovery ? { completionRecovery } : {}) });
    }
    return { contractVersion: 1 as const, issueId, tasks };
  });
}

/** Task-detail GET: read-only, no row locks (BE-16). B8/B9 checks and the B11 header are computed, never stored. */
export async function readFactoryTask(
  core: Pick<StoreCore, 'transaction' | 'owned'>,
  userId: string,
  taskId: string,
): Promise<FactorySnapshot & Partial<FactoryTaskDetail> & Partial<Record<
  'completionRecovery' | 'checkStartRecovery' | 'checkSubmissionRecovery' | 'checkDispatchRecovery', RecoveryHint
>>> {
  return core.transaction(async tx => {
    const task = await core.owned(tx, userId, taskId, false);
    const value = await readTaskSnapshot(tx, task);
    const dispatchRecovery = await readCheckDispatchRecovery(tx, value);
    const detail = await factoryTaskDetail(tx, task);
    const completion = await completedRunForRecovery(tx, task);
    const check = await checkStartForRecovery(tx, task);
    const binding = { taskId: task.id, revision: task.revision };
    return {
      ...value,
      ...detail,
      ...(completion ? { completionRecovery: { binding } } : {}),
      ...(check?.kind === 'unstarted' ? { checkStartRecovery: { binding } } : {}),
      ...(check?.kind === 'unsubmitted' ? { checkSubmissionRecovery: { binding } } : {}),
      ...(dispatchRecovery ? { checkDispatchRecovery: dispatchRecovery } : {}),
    };
  });
}

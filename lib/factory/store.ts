import type { Pool, PoolClient } from 'pg';
import { factoryChanged } from '../live/factory';
import { factoryCheckIndependent } from './check-independence';
import type { FrozenFactoryCheck } from './check-start-recovery';
import {
  factoryBinding,
  FactoryError,
  type FactoryBinding,
  type FactoryBindingInput,
  type FactoryChange,
  type FactoryRevisionBinding,
} from './contract';
import { factoryEventId } from './event-id';
import { applyStoreTransition } from './store-lifecycle-transitions';
import { listIssueTasks, ownedTask, readEventReplay, readFactoryTask, readTaskSnapshot } from './store-reads';
import {
  lockTaskForDispatch,
  resumeEvidenceHandoff,
  retryFactoryTask,
  retryQuestionExecution,
  routeFactoryTask,
} from './store-recovery';
import {
  fail,
  isSelectResult,
  parseTransition,
  terminal,
  type FactoryAttempt,
  type FactoryAuthorize,
  type FactoryCandidate,
  type FactoryGate,
  type FactoryGates,
  type FactoryLifecycle,
  type FactorySnapshot,
  type FactoryTask,
  type FactoryTaskRecord,
  type Recovery,
  type StoreCore,
  type ThreadFactoryTask,
  type Transition,
} from './store-types';
import { readFlowTaskRecord } from './thread-flow-task';
import { withFactoryTransaction } from './transaction';

export {
  isSelectResult,
  type FactoryAttempt,
  type FactoryAuthorize,
  type FactoryCandidate,
  type FactoryGate,
  type FactoryGates,
  type FactoryLifecycle,
  type FactorySnapshot,
  type FactoryTask,
  type FactoryTaskRecord,
  type ThreadFactoryTask,
};

export type FactoryCompletionDispatch = (
  tx: PoolClient,
  store: ReturnType<typeof createFactoryStore>,
  task: FactoryTask,
  run: Record<string, any>,
  checkStart?: FrozenFactoryCheck,
) => Promise<(() => Promise<void>) | undefined>;

/** A lost cloud machine can resume the existing assignment on the same platform. */
export async function adoptDeviceContinuation(tx: PoolClient, userId: string, sourceRunId: string, retryRunId: string) {
  const { rows: bindings } = await tx.query<FactoryTaskRecord & { sourceAttemptId: string; requestEpoch: string | null }>(
    `SELECT t.*,a.id AS "sourceAttemptId",a.output->>'requestEpoch' AS "requestEpoch"
     FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE a."runId"=$1 AND t."userId"=$2 ORDER BY t.id FOR UPDATE OF t`,
    [sourceRunId, userId],
  );
  if (!bindings.length) return 0;
  const { factoryRuntimeForBot } = await import('./runtime');
  for (const bound of bindings) {
    if (!bound.issueId || !bound.sourceEventId || bound.status !== 'running' || bound.attemptId !== bound.sourceAttemptId || bound.requestEpoch !== bound.sourceEventId)
      throw new FactoryError('factoryStale');
    const reason = 'Resume the existing execution after device loss';
    await factoryRuntimeForBot(bound.botId).store.apply(userId, factoryBinding({ ...bound, issueId: bound.issueId }),
      factoryEventId('adopt-retry', retryRunId), { action: 'adopt_retry', runId: retryRunId, reason }, tx);
  }
  return bindings.length;
}

/** No queues, timers or Harness: just transactional state on the existing application pool. */
export function createFactoryStore(
  pool: Pool,
  authorize: FactoryAuthorize,
  botIdOrGates: string | null | FactoryGates = null,
  lifecycle?: FactoryLifecycle,
) {
  const botId = typeof botIdOrGates === 'string' ? botIdOrGates : null;
  if (botIdOrGates && typeof botIdOrGates === 'object') {
    lifecycle = { independent: factoryCheckIndependent, ...lifecycle, gates: { ...botIdOrGates, ...lifecycle?.gates } };
  }
  // #191 can enqueue and bind on its already-open transaction. Its caller
  // owns BEGIN/COMMIT/ROLLBACK; an error must roll back the entire dispatch.
  const transaction = <T>(fn: (tx: PoolClient) => Promise<T>, existing?: PoolClient) =>
    withFactoryTransaction(pool, fn, existing);
  const owned: StoreCore['owned'] = (tx, userId, taskId, lock = true, readScope = 'bot', prefetched) =>
    ownedTask(tx, authorize, botId, userId, taskId, lock, readScope, prefetched);

  async function beginChange(
    tx: PoolClient, userId: string, eventId: string, input: { binding: FactoryRevisionBinding }, owner?: 'retry',
  ): Promise<{ result: FactorySnapshot } | { task: FactoryTask }> {
    const task = await owned(tx, userId, input.binding.taskId);
    if (terminal(task)) fail('factoryStopped');
    const result = await readEventReplay(tx, task, eventId, input, owner);
    if (result) return { result };
    if (task.revision !== input.binding.revision) fail('factoryStale');
    return { task };
  }

  async function revise(tx: PoolClient, task: FactoryTask) {
    task.revision++;
    await tx.query(
      'UPDATE factory_tasks SET stage=$2,status=$3,revision=$4,"attemptId"=$5,"candidateId"=$6,reason=$7,"updatedAt"=now() WHERE id=$1',
      [task.id, task.stage, task.status, task.revision, task.attemptId, task.candidateId, task.reason],
    );
  }

  async function save(tx: PoolClient, task: FactoryTask, eventId: string, request: unknown) {
    const result = await readTaskSnapshot(tx, task);
    await tx.query(
      'INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)',
      [task.id, eventId, JSON.stringify(request), JSON.stringify(result)],
    );
    await lifecycle?.onTransition?.(tx, task);
    await factoryChanged(tx, task);
    return result;
  }

  async function transition(tx: PoolClient, task: FactoryTask, eventId: string, request: Transition, recovery?: Recovery) {
    await applyStoreTransition(tx, task, eventId, request, lifecycle, recovery);
    await revise(tx, task);
    return save(tx, task, eventId, request);
  }

  async function applyChange(tx: PoolClient, userId: string, eventId: string, input: Transition, recovery?: Recovery) {
    const state = await beginChange(tx, userId, eventId, input);
    return 'result' in state ? state.result : transition(tx, state.task, eventId, input, recovery);
  }

  const core: StoreCore = { pool, botId, authorize, transaction, owned, beginChange, applyChange, transition, revise, save };

  const store = {
    resumeEvidenceHandoff: (userId: string, runId: string) => resumeEvidenceHandoff(core, userId, runId),
    lockTask: (tx: PoolClient, userId: string, taskId: string) => owned(tx, userId, taskId),
    /** Read-only GET paths: ownership/scope checked, nothing locked. */
    readTask: (tx: PoolClient, userId: string, taskId: string) => owned(tx, userId, taskId, false),
    /** Read-only flow projection path: supports both issue-bound and thread-only tasks fail-closed. */
    readFlowTask: (tx: PoolClient, userId: string, taskId: string) =>
      readFlowTaskRecord(tx, userId, botId, taskId, task => owned(tx, userId, taskId, false, 'bot', task)),
    /** Human question collections span the user's Bots; the actual task's source and issue ACL still apply. */
    readTaskForUser: (tx: PoolClient, userId: string, taskId: string) => owned(tx, userId, taskId, false, 'user'),
    route: (userId: string, input: unknown, existing?: PoolClient) => routeFactoryTask(core, userId, input, existing),
    read: (userId: string, taskId: string) => readFactoryTask(core, userId, taskId),
    retry: (userId: string, rawBinding: FactoryBindingInput, eventId: string, reason: string, dispatch?: FactoryCompletionDispatch) =>
      retryFactoryTask(core, store, userId, rawBinding, eventId, reason, dispatch),
    /** `anyBot`: every Bot's tasks of the issue (and unscoped ones) in this one read, newest 50 first, as each Bot's store lists them. */
    listForIssue: (userId: string, issueId: string, options: { anyBot?: boolean } = {}) =>
      listIssueTasks(core, userId, issueId, options.anyBot === true, false),
    /** Coordinator context exposes only public state and authorized actions. */
    listPublicForIssue: (userId: string, issueId: string) => listIssueTasks(core, userId, issueId, false, true),
    lockForDispatch: (userId: string, rawBinding: FactoryBinding, eventId: string, tx: PoolClient) =>
      lockTaskForDispatch(core, userId, rawBinding, eventId, tx),
    retryQuestion: (userId: string, rawBinding: FactoryBindingInput, eventId: string, reason: string, questionId: string, tx: PoolClient) =>
      retryQuestionExecution(core, userId, rawBinding, eventId, reason, questionId, tx),
    /** Trusted backend lifecycle actions require installed consumer gates. */
    async apply(userId: string, binding: FactoryBindingInput, eventId: string, change: FactoryChange, existing?: PoolClient): Promise<FactorySnapshot> {
      const input = parseTransition(binding, eventId, change);
      return transaction(tx => applyChange(tx, userId, eventId, input), existing);
    },
  };

  return store;
}

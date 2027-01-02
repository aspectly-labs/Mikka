import { lockAdmittedWorker, lockWorkerForDispatch, saveFrozenWorker } from '../tenant-data/factory-dispatch'
import { factoryRunBotMatches } from './run-scope'
import type { RunInputBlock } from '@mikka/protocol/device'
import type { Pool, PoolClient } from 'pg';
import { requirePendingBlueprintWorker } from './blueprint-authority'
import { assertReviewDevice } from './review-device'
import { freezeWorkerDefinition, retryWorkerDefinition } from '../agent-kit/worker';
import { configureFactoryCheck, factoryRepairBrief, type RepairBrief } from './checks';
import { persistFactoryHandoff } from './handoff';
import { freezeFactoryInput } from './worker-input';
import { factoryReviewPreferences } from '../code-review/configuration';
import type { CodeReviewConfiguration } from '../code-review/settings-contract';
import type { DispatchInput, DispatchResult } from '../run-dispatch';
import { workerDefinitionDigest } from '../agent-kit/worker-digest';
import { factoryBinding, FactoryError, factoryOutcome, factoryOutcomeAllowsGitHubWrite, type FactoryBinding, type FactoryOutcome, type FactoryStage } from './contract';
import { buildFactoryExecutionEnvelope, factoryExecutionEnvelopeSchema, type FactoryExecutionEnvelope } from './execution-envelope';
import { factoryEventId } from './event-id';
import { maskFactoryNote } from './note-mask';
import type { createFactoryStore, FactoryTask, FactorySnapshot } from './store';
import { factoryDispatchSchema, type FactoryDispatchInput } from './dispatch-schema';
export { factoryBinding, factoryDispatchSchema, type FactoryDispatchInput };
export type QueueFactoryRun = (tx: PoolClient, userId: string, input: DispatchInput, sourceRunId?: string) => Promise<DispatchResult>;
export type FactoryQueueContext = {
  threadRepositories?: import('../project-resources/contracts').ThreadRepository[]
  sourceEventId: string
  attemptId: string
  stage?: FactoryStage
  outcome?: FactoryOutcome
  readOnly?: boolean
  allowGitHubWrite?: boolean
  factoryExecution?: FactoryExecutionEnvelope
  previousRunId?: string
  questionOriginRunId?: string
  questionHistoryRunId?: string
  /** Preserve the work thread across fresh roles and repository changes.
   * This binding alone cannot resume the predecessor's native session. */
  repositoryThread?: { threadId: string; environmentId: string | null; threadRelation?: 'side' | null }
}
export type FactoryQueue = (tx: PoolClient, userId: string, input: {
  issueId: string; agentId: string; deviceRepoId: string; note?: string; profileId?: string;
}, botId: string | null, context: FactoryQueueContext) => Promise<{ runId: string }>;

function taskExecutionAuthority(task: FactoryTask) {
  const route = task.route && typeof task.route === 'object' ? task.route as Record<string, unknown> : undefined;
  if (route && 'eveFactory' in route) throw new FactoryError('factoryRouteUnavailable');
  const parsed = route?.factoryExecution !== undefined ? factoryExecutionEnvelopeSchema.safeParse(route.factoryExecution) : null;
  if (parsed && !parsed.success) throw new FactoryError('factoryTransition');
  const envelope = parsed?.success ? parsed.data : undefined;
  const outcome = factoryOutcome(task);
  const readOnly = Boolean(envelope?.readOnly || route?.readOnly === true || outcome === 'answer');
  const allowGitHubWrite = !readOnly && (envelope ? envelope.githubWriteAllowed : true) && factoryOutcomeAllowsGitHubWrite(outcome);
  return { outcome, readOnly, allowGitHubWrite, envelope };
}
/** Installed by the owning consumer; no model may select a callback or gate. */
export interface FactoryDispatchAdapters {
  previousRunId?: string;
  lockAdmission?: (tx: PoolClient, userId: string, input: FactoryDispatchInput, questionOriginRunId?: string) =>
    Promise<{agentId: string; profileId?: string} | void>;
  configure: Partial<Record<FactoryStage, (tx: PoolClient, task: FactoryTask, runId: string) => Promise<void | { reviewConfig?: CodeReviewConfiguration; inputs?: RunInputBlock[]; repair?: RepairBrief }>>>;
  freeze: (tx: PoolClient, task: FactoryTask, runId: string) => Promise<void>;
}
export const defaultFactoryDispatchAdapters: FactoryDispatchAdapters = {
  configure: {
    spec: async(tx,_task,id)=>{await tx.query("UPDATE agent_runs SET kind='plan' WHERE id=$1",[id]);},
    execute: factoryRepairBrief, review: configureFactoryCheck,
  },
  freeze: async(tx,task,id)=>{
    const {rows:[run]}=await tx.query(...lockWorkerForDispatch(task, id));
    if(!run)throw new FactoryError('factoryRunMismatch');
    const prompt = run.prompt;
    const snapshot = retryWorkerDefinition(run.agentDefinition, prompt) ?? freezeWorkerDefinition({
      harness: run.harness, instructions: run.instructions, prompt, parent: null, executionId: null,
    });
    const authority = taskExecutionAuthority(task);
    if (authority.envelope || authority.readOnly || !authority.allowGitHubWrite) {
      snapshot.factoryExecution = authority.envelope ?? buildFactoryExecutionEnvelope({
        entrypoint: 'thread',
        requestedOutcome: authority.outcome,
        readOnly: authority.readOnly,
        hasRepository: authority.allowGitHubWrite,
      });
      if (authority.readOnly) snapshot.readOnly = true;
      if (!authority.allowGitHubWrite) delete snapshot.repositoryAdmission;
      if (typeof snapshot.definitionDigest === 'string' && typeof snapshot.harness === 'string' && typeof snapshot.instructions === 'string') {
        snapshot.definitionDigest = workerDefinitionDigest(snapshot);
      }
    }
    const saved = await tx.query(...saveFrozenWorker(task, id, snapshot));
    if (saved.rowCount !== 1) throw new FactoryError('factoryRunMismatch');
  },
};
export interface FactoryDispatchResult extends FactorySnapshot {
  runId: string; replayed: boolean; binding: FactoryBinding;
}
function fail(code: string): never { throw new FactoryError(code); }
/** Task -> issue/access -> run. The existing queue writes through this transaction.
 * Ledger, queue, server configuration, frozen definition and binding commit together. */
export function createFactoryDispatch(pool: Pool, store: ReturnType<typeof createFactoryStore>, queue: FactoryQueue, adapters: FactoryDispatchAdapters = defaultFactoryDispatchAdapters) {
  return async (userId: string, raw: FactoryDispatchInput, existing?: PoolClient, questionOriginRunId?: string, questionHistoryRunId?: string): Promise<FactoryDispatchResult> => {
    const parsed = factoryDispatchSchema.safeParse(raw);
    if (!parsed.success) fail('factoryInvalid');
    // The note is human text that reaches factory_events.request (the idempotency
    // receipt) and, through the queue, the run prompt: mask it once, before either.
    const request = parsed.data.note === undefined ? parsed.data : { ...parsed.data, note: maskFactoryNote(parsed.data.note) };
    const { binding } = request;
    const { beginFactoryTransaction, commitFactoryTransaction, rollbackFactoryTransaction, forgetFactoryTransaction } = await import('./transaction');
    const tx = existing ?? await pool.connect();
    try {
      if (!existing) await beginFactoryTransaction(tx);
      // A replay uses the original request even if the owner changed Worker defaults.
      const admission = await adapters.lockAdmission?.(tx, userId, request, questionOriginRunId);
      const task = await store.lockTask(tx, userId, binding.taskId);
      if (task.issueId !== binding.issueId) fail('factoryNotFound');
      if (['cancelled','revoked'].includes(task.status)) fail('factoryStopped');
      const eventId = factoryEventId('dispatch-v2', binding.attemptId);
      const { rows: [receipt] } = await tx.query<{ same: boolean; result: FactoryDispatchResult }>(
        'SELECT request=$3::jsonb AS same,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2',
        [task.id,eventId,JSON.stringify(request)]);
      if (receipt) {
        if (!receipt.same) fail('factoryReplayMismatch');
        if (task.revision !== receipt.result.binding.revision || task.attemptId !== binding.attemptId || task.candidateId !== binding.candidateId) fail('factoryStale');
        if (!existing) await commitFactoryTransaction(tx);
        return { ...receipt.result, replayed: true };
      }
      if (task.revision !== binding.revision || task.attemptId !== binding.attemptId || task.candidateId !== binding.candidateId) fail('factoryStale');
      if (task.status !== 'pending' || !['spec','execute','review'].includes(task.stage)) fail('factoryTransition');
      const agentId = admission?.agentId ?? request.agentId;
      if (!agentId) fail('factorySourceMismatch');
      const input = { ...request, agentId, profileId: admission?.profileId };
      const authorized = await requirePendingBlueprintWorker(tx,task);
      const { assertBotWorkerDelegation, bindBotWorkerDelegation } = await import('../eve/authorize-delegation');
      await assertBotWorkerDelegation(tx, userId, task.botId, task.issueId, authorized.stage);
      const configure = adapters.configure[authorized.stage];
      if (!configure) fail('factoryDispatchAdapterRequired');
      const authority = taskExecutionAuthority(task);
      await assertReviewDevice(tx, task, input.deviceRepoId, authority);
      const queued = await queue(tx,userId,{issueId:task.issueId,agentId:input.agentId,deviceRepoId:input.deviceRepoId,note:input.note,...(input.profileId ? {profileId:input.profileId} : {})},task.botId,{sourceEventId:task.sourceEventId,attemptId:task.attemptId,stage:task.stage,outcome:authority.outcome,readOnly:authority.readOnly,allowGitHubWrite:authority.allowGitHubWrite,...(authority.envelope ? {factoryExecution:authority.envelope} : {}),...(adapters.previousRunId ? {previousRunId:adapters.previousRunId} : {}),...(questionOriginRunId ? {questionOriginRunId} : {}),...(questionHistoryRunId ? {questionHistoryRunId} : {})});
      const workerRoute = task.stage === 'spec'
        ? await (await import('./profile-request')).planningWorkerRoute(tx, task)
        : undefined;
      await tx.query('UPDATE factory_attempts SET output=output || $2::jsonb WHERE id=$1', [task.attemptId, JSON.stringify({ requestEpoch: task.sourceEventId, workerRoute })]);
      const configured = await configure(tx,task,queued.runId);
      const handoff = await persistFactoryHandoff(tx, task);
      const inputs = configured?.inputs ?? [];
      if (task.stage === 'spec') {
        const { planningRevisionInput } = await import('./spec-revision');
        inputs.push(...await planningRevisionInput(tx, task));
      }
      if (configured?.reviewConfig) {
        const preferences = factoryReviewPreferences(configured.reviewConfig, '');
        if (preferences.trim()) inputs.push({ kind: 'instructions', text: preferences });
      }
      await tx.query('UPDATE factory_attempts SET output=output || $2::jsonb WHERE id=$1', [task.attemptId, JSON.stringify({ handoff: { eventId: handoff.eventId, digest: handoff.digest, requestEpoch: task.sourceEventId } })]);
      const { rows: [review] } = await tx.query('SELECT output->\'workspaceReview\' AS reference FROM factory_attempts WHERE id=$1 AND "taskId"=$2', [task.attemptId, task.id]);
      let feedback;
      if (review?.reference != null) {
        const { bindReviewBatch } = await import('../coding-workspace/diff/feedback-brief')
        feedback = await bindReviewBatch(tx, task, queued.runId, review.reference)
      }
      await adapters.freeze(tx,task,queued.runId);
      const { rows: [run] } = await tx.query(...lockAdmittedWorker(task, queued.runId));
      if (!run || run.userId !== userId || run.issueId !== task.issueId || !(await factoryRunBotMatches(tx, task, run)) || run.agentId !== input.agentId || run.deviceRepoId !== input.deviceRepoId || run.status !== 'queued' || run.stopRequestedAt || !run.agentDefinition) fail('factoryRunMismatch');
      await freezeFactoryInput(tx, task, run, handoff, input.note, inputs, feedback, configured?.repair);
      // Record exactly the admitted device and harness with this attempt.
      const { rows: [routeDevice] } = run.deviceId
        ? await tx.query<{ kind: string | null }>('SELECT kind FROM devices WHERE id=$1 AND "ownerId"=$2', [run.deviceId, userId])
        : { rows: [] as { kind: string | null }[] }
      const { executionRouteForRun, recordExecutionRoute } = await import('./execution-route')
      await recordExecutionRoute(tx, { taskId: task.id, attemptId: task.attemptId },
        executionRouteForRun(routeDevice?.kind, run.agentDefinition))
      const state = await store.apply(userId,binding,binding.attemptId,{action:'bind_run',runId:run.id},tx);
      await bindBotWorkerDelegation(tx, task.id, task.attemptId, queued.runId);
      const result = {...state,runId:run.id as string,replayed:false,binding:factoryBinding(state.task)};
      await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)',[task.id,eventId,JSON.stringify(request),JSON.stringify(result)]);
      if (!existing) {
        await commitFactoryTransaction(tx);
        // Workflow schemas import factoryBinding from this module. Load the
        // Node lifecycle helper only inside the committed dispatch operation.
        await (await import('../device-gateway-notify')).notifyQueuedLocalRun(tx, userId, run.id);
      }
      return result;
    } catch (error) { if (!existing) await rollbackFactoryTransaction(tx); throw error; }
    finally { if (!existing) { forgetFactoryTransaction(tx); tx.release(); } }
  };
}

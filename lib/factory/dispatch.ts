import { factoryRunBotMatches } from './run-scope'
import type { Pool, PoolClient } from 'pg';
import { freezeWorkerDefinition, retryWorkerDefinition } from '../agent-kit/worker';
import { configureFactoryCheck, factoryRepairBrief } from './checks';
import { factoryHandoffPrompt, persistFactoryHandoff } from './handoff';
import { factoryReviewPreferences } from '../code-review/configuration';
import type { CodeReviewConfiguration } from '../code-review/settings-contract';
import type { DispatchInput, DispatchResult } from '../run-dispatch';
import { workerDefinitionDigest } from '../agent-kit/worker-digest';
import { FactoryError, factoryOutcome, factoryOutcomeAllowsGitHubWrite, type FactoryBinding, type FactoryOutcome, type FactoryStage } from './contract';
import { buildFactoryExecutionEnvelope, factoryExecutionEnvelopeSchema, type FactoryExecutionEnvelope } from './execution-envelope';
import { factoryEventId } from './event-id';
import { maskFactoryNote } from './note-mask';
import type { createFactoryStore, FactoryTask, FactorySnapshot } from './store';
import { factoryDispatchSchema, type FactoryDispatchInput } from './dispatch-schema';
export { factoryDispatchSchema, type FactoryDispatchInput };
export type QueueFactoryRun = (tx: PoolClient, userId: string, input: DispatchInput, sourceRunId?: string) => Promise<DispatchResult>;
export type FactoryQueueContext = {
  sourceEventId: string
  attemptId: string
  stage?: FactoryStage
  outcome?: FactoryOutcome
  readOnly?: boolean
  allowGitHubWrite?: boolean
  factoryExecution?: FactoryExecutionEnvelope
  questionOriginRunId?: string
  questionHistoryRunId?: string
  /** Locked source binding only. A repository switch needs a fresh checkout snapshot. */
  repositoryThread?: { threadId: string | null; environmentId: string | null }
}
export type FactoryQueue = (tx: PoolClient, userId: string, input: {
  issueId: string; agentId: string; deviceRepoId: string; note?: string; profileId?: string;
}, botId: string | null, context: FactoryQueueContext) => Promise<{ runId: string }>;

function taskExecutionAuthority(task: FactoryTask) {
  const route = task.route && typeof task.route === 'object' ? task.route as Record<string, unknown> : undefined;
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
  lockAdmission?: (tx: PoolClient, userId: string, input: FactoryDispatchInput) => Promise<void>;
  configure: Partial<Record<FactoryStage, (tx: PoolClient, task: FactoryTask, runId: string) => Promise<void | { preservePrompt?: true; reviewConfig?: CodeReviewConfiguration }>>>;
  replay?: Partial<Record<FactoryStage, (tx: PoolClient, task: FactoryTask, runId: string) => Promise<void>>>;
  freeze: (tx: PoolClient, task: FactoryTask, runId: string) => Promise<void>;
}
export const defaultFactoryDispatchAdapters: FactoryDispatchAdapters = {
  configure: {
    spec: async(tx,_task,id)=>{await tx.query("UPDATE agent_runs SET kind='plan' WHERE id=$1",[id]);},
    execute: factoryRepairBrief, review: configureFactoryCheck, verify: configureFactoryCheck,
    monitor: async(tx,task,id)=>{const {configureFactoryMonitorDispatch,readMonitorDispatchPublication}=await import('./monitor-dispatch');await configureFactoryMonitorDispatch(tx,task,id,await readMonitorDispatchPublication(tx,task),false);},
  },
  replay: {
    monitor: async(tx,task,id)=>{const {configureFactoryMonitorDispatch,readMonitorDispatchPublication}=await import('./monitor-dispatch');await configureFactoryMonitorDispatch(tx,task,id,await readMonitorDispatchPublication(tx,task),true);},
  },
  freeze: async(tx,task,id)=>{
    const {rows:[run]}=await tx.query('SELECT r.*,a.harness,a.instructions FROM agent_runs r JOIN agents a ON a.id=r."agentId" AND a."userId"=r."userId" WHERE r.id=$1 AND r."userId"=$2 FOR UPDATE OF r FOR SHARE OF a',[id,task.userId]);
    if(!run)throw new FactoryError('factoryRunMismatch');
    // Stage configuration may replace the task brief. Keep the selected role's
    // frozen effective instructions in the real prompt delivered to its harness.
    const profileInstructions=run.agentDefinition?.agentProfile?.instructions;
    const prompt=profileInstructions && !run.prompt.includes(profileInstructions) ? `${run.prompt}\n\n${profileInstructions}` : run.prompt;
    if(prompt.length>100000)throw new FactoryError('factoryCheckBindingMismatch');
    const snapshot=run.agentDefinition?retryWorkerDefinition(run.agentDefinition,prompt):freezeWorkerDefinition({harness:run.harness,instructions:run.instructions,prompt,parent:null,executionId:null});
    const authority = taskExecutionAuthority(task);
    if (snapshot && (authority.envelope || authority.readOnly || !authority.allowGitHubWrite)) {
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
    await tx.query('UPDATE agent_runs SET "agentDefinition"=$2,prompt=$3 WHERE id=$1',[id,JSON.stringify(snapshot),prompt]);
  },
};
export interface FactoryDispatchResult extends FactorySnapshot {
  runId: string; replayed: boolean; binding: FactoryBinding;
}
export const factoryBinding = (task: FactoryTask): FactoryBinding => ({
  taskId: task.id, issueId: task.issueId, attemptId: task.attemptId,
  candidateId: task.candidateId, revision: task.revision,
});
function fail(code: string): never { throw new FactoryError(code); }
/** Task -> issue/access -> run. The existing queue writes through this transaction.
 * Ledger, queue, server configuration, frozen definition and binding commit together. */
export function createFactoryDispatch(pool: Pool, store: ReturnType<typeof createFactoryStore>, queue: FactoryQueue, adapters: FactoryDispatchAdapters = defaultFactoryDispatchAdapters) {
  return async (userId: string, raw: FactoryDispatchInput, existing?: PoolClient, questionOriginRunId?: string, questionHistoryRunId?: string): Promise<FactoryDispatchResult> => {
    const parsed = factoryDispatchSchema.safeParse(raw);
    if (!parsed.success) fail('factoryInvalid');
    // The note is human text that reaches factory_events.request (the idempotency
    // receipt) and, through the queue, the run prompt: mask it once, before either.
    const input = parsed.data.note === undefined ? parsed.data : { ...parsed.data, note: maskFactoryNote(parsed.data.note) };
    const { binding } = input;
    const { beginFactoryTransaction, commitFactoryTransaction, rollbackFactoryTransaction, forgetFactoryTransaction } = await import('./transaction');
    const tx = existing ?? await pool.connect();
    try {
      if (!existing) await beginFactoryTransaction(tx);
      await adapters.lockAdmission?.(tx, userId, input);
      const task = await store.lockTask(tx, userId, binding.taskId);
      if (task.issueId !== binding.issueId) fail('factoryNotFound');
      if (['cancelled','revoked'].includes(task.status)) fail('factoryStopped');
      const eventId = factoryEventId('dispatch-v2', binding.attemptId);
      const { rows: [receipt] } = await tx.query<{ same: boolean; result: FactoryDispatchResult }>(
        'SELECT request=$3::jsonb AS same,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2',
        [task.id,eventId,JSON.stringify(input)]);
      if (receipt) {
        if (!receipt.same) fail('factoryReplayMismatch');
        if (task.revision !== receipt.result.binding.revision || task.attemptId !== binding.attemptId || task.candidateId !== binding.candidateId) fail('factoryStale');
        // A monitor replay must retain its original, still-valid publication
        // binding. This validates the frozen run without granting new authority.
        const replay = adapters.replay?.[task.stage];
        if (task.stage === 'monitor' && !replay) fail('factoryDispatchAdapterRequired');
        await replay?.(tx,task,receipt.result.runId);
        if (!existing) await commitFactoryTransaction(tx);
        return { ...receipt.result, replayed: true };
      }
      if (task.revision !== binding.revision || task.attemptId !== binding.attemptId || task.candidateId !== binding.candidateId) fail('factoryStale');
      if (task.status !== 'pending' || !['spec','execute','review','verify','monitor'].includes(task.stage)) fail('factoryTransition');
      const configure = adapters.configure[task.stage];
      if (!configure) fail('factoryDispatchAdapterRequired');
      const authority = taskExecutionAuthority(task);
      const queued = await queue(tx,userId,{issueId:task.issueId,agentId:input.agentId,deviceRepoId:input.deviceRepoId,note:input.note,...(input.profileId ? {profileId:input.profileId} : {})},task.botId,{sourceEventId:task.sourceEventId,attemptId:task.attemptId,stage:task.stage,outcome:authority.outcome,readOnly:authority.readOnly,allowGitHubWrite:authority.allowGitHubWrite,...(authority.envelope ? {factoryExecution:authority.envelope} : {}),...(questionOriginRunId ? {questionOriginRunId} : {}),...(questionHistoryRunId ? {questionHistoryRunId} : {})});
      await tx.query('UPDATE factory_attempts SET output=output || $2::jsonb WHERE id=$1', [task.attemptId, JSON.stringify({ requestEpoch: task.sourceEventId })]);
      const configured = await configure(tx,task,queued.runId);
      const handoff = await persistFactoryHandoff(tx, task);
      const handoffText = factoryHandoffPrompt(handoff);
      if (configured?.preservePrompt) {
        // Automatic repair keeps the entire admitted request. A later handoff
        // must not silently remove its final criteria before the definition freezes.
        const { rows: [configuredRun] } = await tx.query('SELECT prompt FROM agent_runs WHERE id=$1', [queued.runId]);
        if (!configuredRun || configuredRun.prompt.length + handoffText.length > 100000) fail('factoryCheckBindingMismatch');
        await tx.query('UPDATE agent_runs SET prompt=prompt || $2 WHERE id=$1', [queued.runId, handoffText]);
      } else {
        await tx.query('UPDATE agent_runs SET prompt=left(prompt,$2) || $3,"promptTaskStart"=CASE WHEN "promptTaskStart" IS NOT NULL AND "promptTaskLength" IS NOT NULL THEN LEAST("promptTaskStart",$2) END,"promptTaskLength"=CASE WHEN "promptTaskStart" IS NOT NULL AND "promptTaskLength" IS NOT NULL THEN LEAST("promptTaskLength",GREATEST(0,$2-"promptTaskStart")) END WHERE id=$1', [queued.runId, 100000 - handoffText.length, handoffText]);
      }
      if (configured?.reviewConfig) {
        const { rows: [row] } = await tx.query<{ prompt: string }>('SELECT prompt FROM agent_runs WHERE id=$1', [queued.runId]);
        const preferences = factoryReviewPreferences(configured.reviewConfig, row.prompt);
        if (preferences) await tx.query('UPDATE agent_runs SET prompt=prompt || $2 WHERE id=$1', [queued.runId, preferences]);
      }
      await tx.query('UPDATE factory_attempts SET output=output || $2::jsonb WHERE id=$1', [task.attemptId, JSON.stringify({ handoff: { eventId: handoff.eventId, digest: handoff.digest, requestEpoch: task.sourceEventId } })]);
      const { rows: [review] } = await tx.query('SELECT output->\'workspaceReview\' AS reference FROM factory_attempts WHERE id=$1 AND "taskId"=$2', [task.attemptId, task.id]);
      if (review?.reference != null) await (await import('../coding-workspace/diff/feedback-brief')).appendReviewBatchToRun(tx, task, queued.runId, review.reference);
      await adapters.freeze(tx,task,queued.runId);
      const { rows: [run] } = await tx.query('SELECT * FROM agent_runs WHERE id=$1 FOR UPDATE',[queued.runId]);
      if (!run || run.userId !== userId || run.issueId !== task.issueId || !(await factoryRunBotMatches(tx, task, run)) || run.agentId !== input.agentId || run.deviceRepoId !== input.deviceRepoId || run.status !== 'queued' || run.stopRequestedAt || !run.agentDefinition) fail('factoryRunMismatch');
      // #3081: the run's actual place (its device row) and frozen harness must
      // resolve to a route in the explicit execution matrix. An unmatched
      // combination refuses the dispatch outright — no substitution and no
      // silent fallback. The resolved route is frozen on the attempt as its
      // audit receipt in the same transaction as the run binding.
      const { rows: [routeDevice] } = run.deviceId
        ? await tx.query<{ kind: string | null }>('SELECT kind FROM devices WHERE id=$1 AND "ownerId"=$2', [run.deviceId, userId])
        : { rows: [] as { kind: string | null }[] }
      const { executionRouteForRun, recordExecutionRoute } = await import('./execution-route')
      const eveProvider = typeof run.agentDefinition?.provider === 'string' && run.agentDefinition?.executor === 'eve_factory'
        ? run.agentDefinition.provider : null
      await recordExecutionRoute(tx, { taskId: task.id, attemptId: task.attemptId },
        executionRouteForRun({ deviceKind: routeDevice?.kind ?? null, harness: eveProvider ? null : (typeof run.agentDefinition?.harness === 'string' ? run.agentDefinition.harness : null), provider: eveProvider }))
      const state = await store.apply(userId,binding,binding.attemptId,{action:'bind_run',runId:run.id},tx);
      const result = {...state,runId:run.id as string,replayed:false,binding:factoryBinding(state.task)};
      await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)',[task.id,eventId,JSON.stringify(input),JSON.stringify(result)]);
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

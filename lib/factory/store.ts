import { registerFactoryProfile, withFactoryTransaction } from './transaction'
import { adoptThreadProviderContinuation, readOwnedThreadFlowTask } from './thread-flow-task'
import { withDatabaseClient } from '../db'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns, factoryTasks, runCaptures, runChunks, type factoryAttempts, type factoryCandidates } from '../db/schema'
import { secretMaskerFor } from '../secrets/runtime'
import { factoryEventId } from "./event-id";
import { readIssueMetadata } from "../issue-metadata";
import type { JSONContent } from "@tiptap/core";
import { factoryNextStage, factoryReviewPerformed } from './flow'
import { checkFactoryRepairBudget } from './check-recovery-evidence'
import { assertQuestionExecutionRetry } from './questions/execution-continuation'
import { executionMatchesCandidate } from './execution-receipt'
import type { RunReport } from '@mikka/protocol/run'
import { isDeepStrictEqual } from 'node:util'
import { completeFactoryExecution, executionEvidenceEnvironment } from './completed-execution'
import { completeFactoryIssue } from './merge'
import { readAnswerIssueStart } from '../tenant-data/factory-progress'
import { enforceSourceFactoryExecution } from './execution-envelope'
import { completedRunForRecovery } from './completion-recovery'
import { checkStartForRecovery, assertRecoveredCheck, type FactoryCheckStartRecovery, type FrozenFactoryCheck } from './check-start-recovery'
import { candidateRecheckForRecovery, candidateRecheckRound, refreshRecheckSource, admitRecheckSource } from './candidate-recheck'
import { retainedDeliverableForRecovery, type ObserveRetainedDeliverable, type RetainedDeliverableScope } from './deliverable-recovery'
import { snapshotMatchesScope } from './deliverable-snapshot'
import { quotaContinuationMatches } from "../run-quota-continuation";
import { runPolicySchema } from '@mikka/protocol/agent-policy';
import { intersectRunPolicy } from '../run-assignment-policy';
import { factoryRunBotMatches } from './run-scope'
import { randomUUID } from "node:crypto";
import { factoryChanged } from '../live/factory';
import { issueListChanged } from '../live/lists';
import { factoryCheckIndependent } from "./check-independence";
import { maskFactoryNote } from "./note-mask";
import { factoryTaskDetail, type FactoryTaskDetail } from "./task-detail";
import { readFactoryFlowStates } from './public-flow';
import { publicFactoryTaskSummary, type FactoryPublicTaskSummary } from './public-task';
import { factoryScopeAllows, type FactoryIssueScope } from "./scope";
import { runtimeEnv } from '@/lib/env/server';
import { captureIdOf, hasFactoryVisualEvidence, factoryHandoffEvidenceError, factoryEvidenceBlockReason, FACTORY_VISUAL_EVIDENCE_REQUIRED, FACTORY_PUBLIC_EVIDENCE_REQUIRED } from "./evidence";
import { escapeLiteral, type Pool, type PoolClient, type QueryResult } from "pg";
import { z } from "zod";
import { daemonTestMode, repositoryBindingMatches } from '@mikka/protocol/repository'
import {
  revisionBindingSchema,
  factoryRetrySchema,
  factoryFlowVersion,
  factoryOutcome,
  changeSchema,
  FactoryError,
  routeSchema,
  routeStage,
  factoryBinding, type FactoryBinding,
  type FactoryBindingInput,
  type FactoryChange,
  type FactoryFinish,
  type FactoryRevisionBinding,
  type FactoryStage,
} from "./contract";

export function isSelectResult(value: unknown): value is Pick<QueryResult, 'command' | 'rows'> {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<QueryResult>;
  return result.command === 'SELECT' && Array.isArray(result.rows)
    && result.rows.every(row => row !== null && typeof row === 'object' && !Array.isArray(row));
}

type ProviderRun = Parameters<typeof import('../run-provider-fallback').providerContinuationMatches>[0]
const evidenceRefusalCodeSchema = z.object({ code: z.enum([FACTORY_VISUAL_EVIDENCE_REQUIRED, FACTORY_PUBLIC_EVIDENCE_REQUIRED]) });
const evidenceBlockBindingSchema = evidenceRefusalCodeSchema.extend({ eventId: z.uuid(), candidateId: z.uuid(), sourceEventId: z.uuid() });
const handoffEvidenceSchema = evidenceBlockBindingSchema.extend({
  action: z.enum(['advance','retry','retry_publication','snapshot_recovery']), stage: z.string(), status: z.string(), reason: z.string(),
});

/** Model changes are authorized by the host receipt. Repository authority
 * remains independently checked, including read-only and no-repository runs
 * which intentionally have no writable publication admission. */
async function providerRepositoryRetryMatches(tx: PoolClient, prior: ProviderRun, retry: ProviderRun) {
  if (prior.agentDefinition?.repositoryAdmission || retry.agentDefinition?.repositoryAdmission)
    return (await import('../run-admission-store')).admittedRepositoryRetryMatches(tx, prior, retry)
  const { rows } = await tx.query(`SELECT r.id,repo."repoPath",repo."remoteUrl",d.kind,b."workspaceId",b."botId"
    FROM agent_runs r JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=r."deviceId"
    JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId"
    JOIN agents a ON a.id=r."agentId" AND a."userId"=r."userId" AND (a."deviceId"=d.id OR d.kind='cloud')
    LEFT JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId"
    WHERE r.id=ANY($1::uuid[]) AND r."userId"=$2 AND r."issueId"=$3`, [[prior.id, retry.id], prior.userId, prior.issueId])
  const before = rows.find(row => row.id === prior.id), after = rows.find(row => row.id === retry.id)
  if (!before || !after) return false
  if (!before.remoteUrl && !after.remoteUrl)
    return before.kind === 'cloud' && after.kind === 'cloud' && before.repoPath === after.repoPath &&
      Boolean(before.workspaceId && before.botId) && before.workspaceId === after.workspaceId && before.botId === after.botId &&
      before.workspaceId === prior.agentDefinition?.executionIdentity?.workspaceId && after.workspaceId === retry.agentDefinition?.executionIdentity?.workspaceId
  if (prior.agentDefinition?.readOnly !== true || retry.agentDefinition?.readOnly !== true || !before.remoteUrl || !after.remoteUrl) return false
  const options = { allowFile: daemonTestMode(runtimeEnv()) }
  return before.repoPath === after.repoPath &&
    repositoryBindingMatches(before.repoPath, before.remoteUrl, options) &&
    repositoryBindingMatches(after.repoPath, after.remoteUrl, options)
}

type TaskRow = typeof factoryTasks.$inferSelect;
export type FactoryTaskRecord = Omit<TaskRow, 'createdAt' | 'updatedAt' | 'workspaceId' | 'threadId' | 'route'> & {
  workspaceId?: TaskRow['workspaceId'];
  threadId?: TaskRow['threadId'];
  route: TaskRow['route'] & { flowVersion?: 2; entrypoint?: import('./contract').FactoryOutcomeResolutionInput['entrypoint'] };
};
export type FactoryTask = FactoryTaskRecord & {
  issueId: string;
  sourceEventId: string;
};
export type ThreadFactoryTask = FactoryTaskRecord & {
  threadId: string;
};

/** Bind a host-created provider continuation before its queue transaction is
 * committed. Otherwise a polling daemon could claim it as a non-Factory run
 * between queue publication and completion reconciliation. */
export async function adoptProviderContinuation(tx: PoolClient, userId: string, sourceRunId: string, retryRunId: string,
  storeFor?: (botId: string | null) => ReturnType<typeof createFactoryStore>) {
  const { rows: bindings } = await tx.query<FactoryTaskRecord & { sourceAttemptId: string; requestEpoch: string | null }>(`SELECT t.*,a.id AS "sourceAttemptId",
    COALESCE(a.output->>'requestEpoch',t."sourceEventId"::text) AS "requestEpoch"
    FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId"
    WHERE a."runId"=$1 AND t."userId"=$2 ORDER BY t.id FOR UPDATE OF t`, [sourceRunId, userId])
  if (!bindings.length) return 0
  const needsIssueStore = !storeFor && bindings.some(bound => Boolean(bound.issueId))
  const runtime = needsIssueStore ? await import('./runtime') : null
  const stores = storeFor ?? ((botId: string | null) => runtime!.factoryRuntimeForBot(botId).store)
  for (const bound of bindings) {
    if (!bound.issueId && bound.threadId) {
      await adoptThreadProviderContinuation(tx, { ...bound, threadId: bound.threadId }, sourceRunId, retryRunId)
      continue
    }
    if (!bound.issueId || !bound.sourceEventId || bound.status !== 'running' || bound.attemptId !== bound.sourceAttemptId || bound.requestEpoch !== bound.sourceEventId)
      throw new FactoryError('factoryStale')
    await stores(bound.botId).apply(userId, factoryBinding({ ...bound, issueId: bound.issueId }),
      factoryEventId('adopt-retry', retryRunId), { action: 'adopt_retry', runId: retryRunId, reason: 'Continue with the next preferred model after the provider failed' }, tx)
  }
  return bindings.length
}

export type FactoryTaskSummary = Pick<FactoryTask, "id" | "issueId" | "stage" | "status" | "revision" | "attemptId" | "candidateId" | "reason"> & {
  isSkillCandidate: boolean;
  /** The run that produced the candidate, so acceptance can sit beside its thread. */
  candidateRunId: string | null;
  /** Commit of the current candidate, so a card can tell a stale approval apart without the ledger. */
  candidateSha: string | null;
  /** Latest publication for the current candidate, if any. */
  publication: FactoryPublicationSummary | null;
  /** Host-confirmed completed execution or retained delivery that can enter fresh checks. */
  completionRecovery?: RecoveryHint;
};
type FactoryPublicationStatus = "reserved" | "uncertain" | "succeeded" | "failed";
export interface FactoryPublicationSummary {
  id: string;
  approvalId: string;
  status: FactoryPublicationStatus;
  action: string;
  target: string;
  /** ISO 8601 UTC, e.g. 2026-10-30T05:00:00.000Z */
  createdAt: string;
  finishedAt: string | null;
}
function publicationSummary(row: FactoryPublicationSummary | null): FactoryPublicationSummary | null {
  if (!row) return null;
  return { ...row, createdAt: new Date(row.createdAt).toISOString(), finishedAt: row.finishedAt ? new Date(row.finishedAt).toISOString() : null };
}
export type FactoryAttempt = Omit<typeof factoryAttempts.$inferSelect, 'createdAt' | 'finishedAt'>;
type CandidateRow = typeof factoryCandidates.$inferSelect;
export type FactoryCandidate = Omit<CandidateRow, 'createdAt' | 'previewDatabaseBranch' | 'machineName' | 'kind'> & {
  kind?: CandidateRow['kind'];
};
export interface FactorySnapshot {
  contractVersion: 1;
  task: FactoryTask;
  attempts: FactoryAttempt[];
  candidates: FactoryCandidate[];
  /** The transition was refused after its blocked state was committed. */
  refusal?: { code: string };
}
/** A store-owned issue snapshot from the same APP transaction. GETs use MVCC;
 * write callers lock their own rows. This replaces a second issue read, never
 * the current membership check. */
export type FactoryLockedIssue = FactoryIssueScope & { id: string; deleted: boolean };
export type FactoryAuthorize = (
  userId: string,
  issueId: string,
  tx: PoolClient,
  lockedIssue?: Readonly<FactoryLockedIssue>,
) => Promise<boolean>;
type Transition = { binding: FactoryRevisionBinding; change: FactoryChange };
type RetryInput = { binding: FactoryRevisionBinding; change: z.infer<typeof factoryRetrySchema> };
type RecoveryHint = { binding: FactoryRevisionBinding };
type OwnerResult = { result: FactorySnapshot; start?: () => Promise<void> };
type Completion = { kind: 'completion'; task: FactoryTask; runId: string; sessionId: string };
type Recovery = Completion | { kind: 'question'; task: FactoryTask; runId: string } | FactoryCheckStartRecovery;
export type FactoryCompletionDispatch = (tx: PoolClient, store: ReturnType<typeof createFactoryStore>, task: FactoryTask, run: Record<string, any>, checkStart?: FrozenFactoryCheck) => Promise<(() => Promise<void>) | undefined>;
type FinishRun = Pick<typeof agentRuns.$inferSelect,
  'id' | 'botId' | 'deviceId' | 'workspaceId' | 'sessionId' | 'status' | 'stopReason' | 'stopRequestedAt' | 'startedAt' | 'finishedAt'
> & { report: RunReport | null };
export type FactoryGate = (
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: FactoryFinish,
  run: FinishRun | undefined,
) => Promise<boolean>;
export type FactoryGates = Partial<
  Record<"review" | "verify" | "approval" | "publish", FactoryGate>
>;
/** Host-installed callbacks run inside the authorized task transaction. */
export interface FactoryLifecycle {
  gates?: FactoryGates;
  onTransition?: (tx: PoolClient, task: FactoryTask) => Promise<void>;
  independent?: (tx: PoolClient, task: FactoryTask, runId: string) => Promise<boolean>;
}
const terminal = (task: FactoryTask) =>
  task.status === "cancelled" || task.status === "revoked";
function fail(code: string): never {
  throw new FactoryError(code);
}
const uuid = (value: string) => {
  if (!z.uuid().safeParse(value).success) fail("factoryInvalid");
};
function parseTransition(rawBinding: FactoryBindingInput, eventId: string, rawChange: FactoryChange): Transition {
  const binding = revisionBindingSchema.safeParse(rawBinding);
  const change = changeSchema.safeParse(rawChange);
  if (!binding.success || !change.success || JSON.stringify(change.data).length > 100_000) fail('factoryInvalid');
  uuid(eventId);
  return { binding: binding.data, change: change.data };
}

async function lockedRun(tx: PoolClient, task: FactoryTask, runId: string) {
  const {
    rows: [run],
  } = await tx.query(
    'SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "issueId"=$3 FOR UPDATE',
    [runId, task.userId, task.issueId],
  );
  if (!run) fail("factoryRunMismatch");
  return run;
}
async function requireActiveBinding(tx: PoolClient, task: FactoryTask, run: Pick<FinishRun, "id" | "botId" | "stopRequestedAt">) {
  if (run.stopRequestedAt || !(await factoryRunBotMatches(tx, task, run))) fail("factoryRunMismatch");
}
async function runFor(tx: PoolClient, task: FactoryTask, runId: string) {
  const run = await lockedRun(tx, task, runId);
  await requireActiveBinding(tx, task, run);
  return run;
}
async function freshAttempt(
  tx: PoolClient,
  task: FactoryTask,
  stage: FactoryStage,
  reason: string,
  ownerRecheckEventId?: string,
) {
  const id = randomUUID();
  await tx.query(
    `INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"candidateId",reason,output)
    SELECT $1,$2,$3,coalesce(max(ordinal) FILTER (WHERE stage=$3),0)+1,coalesce(max(position),0)+1,'pending',$4,$5,$6 FROM factory_attempts WHERE "taskId"=$2`,
    [id, task.id, stage, task.candidateId, reason, JSON.stringify({ requestEpoch: task.sourceEventId, ownerRecheckEventId })],
  );
  task.attemptId = id;
  task.reason = reason;
  task.stage = stage;
  task.status = "pending";
}

async function blockHandoff(tx: PoolClient, task: FactoryTask, eventId: string, action: 'advance' | 'retry' | 'retry_publication' | 'snapshot_recovery', reason: string,
  completedProducer?: {runId:string;sessionId:string}) {
  const error = await factoryHandoffEvidenceError(tx, task, completedProducer);
  if (!error) return false;
  const receipt = { code: error.code, eventId, action, candidateId: task.candidateId,
    sourceEventId: task.sourceEventId, stage: task.stage, status: task.status, reason };
  // Preserve the completed review. This is a handoff refusal, not another
  // review result; the publication completion event can resume this receipt.
  await tx.query(`UPDATE factory_attempts SET output=COALESCE(output,'{}'::jsonb)||jsonb_build_object('handoffEvidence',$2::jsonb) WHERE id=$1`,
    [task.attemptId, JSON.stringify(receipt)]);
  task.status = 'blocked';
  task.reason = factoryEvidenceBlockReason(error.code);
  return true;
}

async function retryingEvidenceBlockedExecution(tx: PoolClient, task: FactoryTask, attempt: FactoryAttempt) {
  if (task.stage !== 'execute' || task.status !== 'blocked' || !task.candidateId) return false;
  const parsed = evidenceBlockBindingSchema.safeParse(attempt.output.handoffEvidence ?? attempt.output.evidenceGate);
  if (!parsed.success || parsed.data.candidateId !== task.candidateId || parsed.data.sourceEventId !== task.sourceEventId) return false;
  const { rows: [receipt] } = await tx.query('SELECT request,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [task.id,parsed.data.eventId]);
  const recorded = receipt?.result?.task, requested = receipt?.request?.change;
  if (!recorded || recorded.revision !== task.revision || recorded.attemptId !== task.attemptId || recorded.candidateId !== task.candidateId ||
    recorded.sourceEventId !== task.sourceEventId || recorded.stage !== 'execute' || recorded.status !== 'blocked' || receipt.result.refusal?.code !== parsed.data.code) return false;
  return requested?.action === 'advance' && requested.stage === 'approval' ||
    requested?.action === 'finish' && requested.status === 'passed' && parsed.data.code === FACTORY_VISUAL_EVIDENCE_REQUIRED;
}

async function applyCancelOrRevokeChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: "cancel" | "revoke" }>,
) {
  const { userId } = task;
  task.status = change.action === "cancel" ? "cancelled" : "revoked";
  task.reason = change.reason;
  if (!["passed", "failed", "blocked"].includes(attempt.status))
    await tx.query('UPDATE factory_attempts SET status=$2,reason=$3,"finishedAt"=clock_timestamp() WHERE id=$1',
      [attempt.id, task.status, task.reason]);
  await tx.query(
    `UPDATE agent_runs SET "stopRequestedAt"=coalesce("stopRequestedAt",now()),"updatedAt"=now()
    WHERE id IN (SELECT "runId" FROM factory_attempts WHERE "taskId"=$1) AND "userId"=$2 AND "issueId"=$3
    AND status IN ('queued','preparing','running','waiting_input','finishing')`,
    [task.id, userId, task.issueId],
  );
  await tx.query(`UPDATE run_tokens SET "revokedAt"=coalesce("revokedAt",now())
    WHERE "userId"=$2 AND "runId" IN (SELECT a."runId" FROM factory_attempts a JOIN agent_runs r ON r.id=a."runId" AND r."userId"=$2 AND r."issueId"=$3 WHERE a."taskId"=$1)`, [task.id, userId, task.issueId]);
  // An open question is the task's 等待你 marker: a cancelled task cannot stay waiting.
  await tx.query(`UPDATE factory_questions SET status='cancelled',reason=$2,revision=revision+1,"updatedAt"=now()
    WHERE "taskId"=$1 AND status IN ('open','waiting_user')`, [task.id, change.reason]);
  // The person canceling the Factory work cancels its task in the same transaction (#1863); a
  // status they already closed stays. Internal cancels (e.g. a replacement thread) leave it,
  // and the issue carries its own tenant: a member stopping shared work still closes it.
  if (change.action === "cancel" && !change.internal) {
    await tx.query(
      `WITH saved AS (
         UPDATE issues i SET status='canceled',revision=i.revision+1,"updatedAt"=now()
         WHERE i.id=$1 AND i.status NOT IN ('done','canceled','duplicate')
         RETURNING i.id,i."userId",i.revision,i.title,i.content,i.status,i.priority)
       INSERT INTO issue_versions (id,"issueId","userId",revision,title,content,status,priority,actor_type,actor_id)
       SELECT gen_random_uuid(),id,"userId",revision,title,content,status,priority,'user',$2 FROM saved`,
      [task.issueId, userId],
    );
    await issueListChanged(tx, task.issueId);
  }
}

async function allowedSource(
  tx: PoolClient, userId: string, eventId: string,
  { issueId, botId }: Pick<FactoryTask, "issueId" | "botId">,
  { lock = true, withPayload, clarification }: { lock?: boolean; withPayload?: boolean; clarification?: FactoryTask },
) {
  // Coordinator backfill may move a null-Bot source. Keep it pinned through the write.
  const { rows } = await tx.query(
    `SELECT e.id${withPayload ? ',e.payload' : ''} FROM coordinator_events e
      WHERE e.id=$1 AND e."userId"=$2 AND e.kind='user_message' AND e."botId" IS NOT DISTINCT FROM $3::uuid
        AND (e."issueId" IS NULL OR e."issueId"=$4)
        AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM bots b WHERE b.id=$3 AND b."ownerId"=$2))
        ${clarification ? `AND e.id<>$5 AND e."createdAt">=(SELECT "createdAt" FROM coordinator_events WHERE id=$5)
          AND NOT EXISTS (
            SELECT 1 FROM factory_events f WHERE f."taskId"=$6
              AND f.result#>>'{task,attemptId}'=$7 AND f.request#>>'{change,action}'='resolve'
              AND lower(f.request#>>'{change,sourceEventId}')=e.id::text
          )` : ''}
        ${lock && botId === null ? 'FOR SHARE OF e' : ''}`,
    [eventId, userId, botId, issueId, ...(clarification ? [clarification.sourceEventId, clarification.id, clarification.attemptId] : [])],
  );
  return rows.length === 1 ? rows[0] : undefined;
}

async function applyResolveChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: "resolve" }>,
) {
  if (task.stage !== "clarify" || task.status !== "waiting") fail("factoryTransition");
  if (!(await allowedSource(tx, task.userId, change.sourceEventId, task, { clarification: task })))
    fail("factorySourceMismatch");
  const stage = routeStage({ ...change, outcome: factoryOutcome(task) });
  const resolved = stage !== "clarify";
  task.reason = change.rationale;
  await tx.query(
    `UPDATE factory_attempts SET status=$2,reason=$3,output=$4,
       "finishedAt"=CASE WHEN $2='passed' THEN clock_timestamp() END WHERE id=$1`,
    [attempt.id, resolved ? "passed" : "waiting", task.reason,
      JSON.stringify({ sourceEventId: change.sourceEventId, [resolved ? "resolution" : "unresolved"]: change })],
  );
  if (resolved) await freshAttempt(tx, task, stage, change.rationale);
}

async function applyAdoptRetryChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: "adopt_retry" }>,
) {
  if (!["spec", "execute", "review", "verify"].includes(task.stage) || !attempt.runId || !["running", "failed"].includes(task.status))
    fail("factoryTransition");
  const prior = await runFor(tx, task, attempt.runId);
  const retry = await runFor(tx, task, change.runId);
  const providerRetry = prior.stopReason === "provider_failure" && prior.status === "failed";
  const quotaRetry = prior.stopReason === "quota_exhausted" && ["failed", "paused"].includes(prior.status);
  if ((providerRetry || quotaRetry) && await candidateRecheckRound(tx, task)) fail('factoryRunMismatch');
  if (
    (!providerRetry && !quotaRetry && (prior.stopReason !== "device_lost" || prior.status !== "failed")) ||
    retry.retryOf !== prior.id ||
    (providerRetry ? !(await (await import('../run-provider-fallback')).providerContinuationMatches(prior, retry)) || !(await providerRepositoryRetryMatches(tx, prior, retry))
      : retry.agentId !== prior.agentId && !(await (await import('../run-admission-store')).admittedRepositoryRetryMatches(tx, prior, retry))) ||
    retry.kind !== prior.kind || retry.baseBranch !== prior.baseBranch ||
    (!providerRetry && (quotaRetry ? !quotaContinuationMatches(prior, retry) : retry.agentDefinition?.definitionDigest !== prior.agentDefinition?.definitionDigest))
  )
    fail("factoryRunMismatch");
  await tx.query(
    'UPDATE factory_attempts SET status=\'failed\',reason=$2,"sessionId"=$3,output=output || $4::jsonb,"finishedAt"=clock_timestamp() WHERE id=$1',
    [attempt.id, String(prior.error ?? (providerRetry ? "Model provider failed" : "Device lost")).slice(0, 4000), prior.sessionId, JSON.stringify(providerRetry ? { recovery: "provider_failure" } : {})],
  );
  if (task.stage === "execute") task.candidateId = null;
  await freshAttempt(tx, task, task.stage, change.reason);
  await tx.query('UPDATE factory_attempts SET status=\'running\',"runId"=$2,"sessionId"=$3 WHERE id=$1', [task.attemptId, retry.id, retry.sessionId]);
  if (["review", "verify"].includes(task.stage)) {
    // Checks restart independently on the same candidate; they never
    // resume the failed/paused CLI session or acquire its observations.
    if (!task.workspaceId || retry.workspaceId !== task.workspaceId || prior.workspaceId !== task.workspaceId) fail("factoryRunMismatch");
    const { admitWorkThread } = await import('../threads/store');
    const database = drizzle(tx);
    const threadId = retry.thread_id && retry.thread_id !== prior.thread_id
      ? retry.thread_id
      : await admitWorkThread(database, {
        workspaceId: task.workspaceId, ownerId: task.userId, issueId: task.issueId,
        botId: retry.botId, environmentId: retry.agentDefinition?.projectExecution?.environment?.id ?? null,
      });
    const definition = (await import('../agent-kit/worker')).retryWorkerDefinition(retry.agentDefinition, prior.prompt);
    if (!definition) fail("factoryRunMismatch");
    const updated = await database.update(agentRuns).set({
      retryOf: null, sessionId: null, threadId, prompt: prior.prompt,
      agentDefinition: sql`jsonb_set(${agentRuns.agentDefinition}, '{promptDigest}', to_jsonb(${definition.promptDigest}::text))`,
      promptTaskStart: prior.promptTaskStart, promptTaskLength: prior.promptTaskLength,
    }).where(and(
      eq(agentRuns.id, retry.id), eq(agentRuns.retryOf, prior.id), eq(agentRuns.userId, task.userId),
      eq(agentRuns.workspaceId, task.workspaceId), eq(agentRuns.issueId, task.issueId),
    ));
    if (updated.rowCount !== 1) fail("factoryRunMismatch");
    const check = attempt.output.check;
    if (providerRetry && (!check || typeof check !== "object" || Array.isArray(check))) fail("factoryRunMismatch");
    const assignment = { check: providerRetry ? { ...(check as Record<string, unknown>), deviceRepoId: retry.deviceRepoId, environment: `device:${retry.deviceId}`,
        ...(retry.agentDefinition?.policyCeiling ? { policy: intersectRunPolicy(runPolicySchema.parse((check as Record<string, unknown>).policy), retry.agentDefinition.policyCeiling) } : {}) } : check };
    await tx.query('UPDATE factory_attempts SET "sessionId"=NULL,output=output || $2::jsonb WHERE id=$1', [task.attemptId, JSON.stringify(assignment)]);
    await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [task.id, factoryEventId(providerRetry ? 'provider-check-continuation' : 'quota-check-continuation', prior.id), JSON.stringify({ priorRunId: prior.id }), JSON.stringify({ runId: retry.id })]);
  }
  task.status = "running";
}

async function applyBindRunChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: "bind_run" }>,
) {
  if (task.status !== "pending" || attempt.runId || task.stage === "monitor") fail("factoryTransition");
  const run = await runFor(tx, task, change.runId);
  const expectedKind = task.stage === "spec" ? "plan" : task.stage === "execute" ? "implement" : ["review", "verify"].includes(task.stage) ? "acceptance" : null;
  if (!expectedKind || run.kind !== expectedKind) fail("factoryRunMismatch");
  if (!["queued", "preparing", "running", "waiting_input", "finishing"].includes(run.status)) fail("factoryRunMismatch");
  if (["review", "verify"].includes(task.stage)) {
    const { rows } = await tx.query('SELECT 1 FROM factory_attempts WHERE "taskId"=$1 AND "runId"=$2', [task.id, run.id]);
    if (rows.length) fail("factoryIndependentRunRequired");
  }
  await tx.query(`UPDATE factory_attempts SET "runId"=$2,"sessionId"=$3,status='running',reason=$4,"finishedAt"=NULL WHERE id=$1`,
    [attempt.id, run.id, run.sessionId, task.reason]);
  if (["review", "verify"].includes(task.stage)) {
    // Binding changes this run's role, not the Task executor's role.
    // Its durable fence is SQL-atomic; push close only after commits.
    await (await import('../coding-workspace/review-sessions')).reviewRunBecameChecker(tx, run.id);
  }
  task.status = "running";
}

async function applyCandidateChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: "candidate" }>,
  recovering: boolean,
) {
  if (
    task.stage !== "execute" ||
    factoryOutcome(task) === "answer" ||
    task.candidateId !== null || attempt.candidateId !== null ||
    (task.status !== "running" && !(recovering && task.status === 'blocked')) ||
    attempt.runId !== change.runId
  )
    fail("factoryTransition");
  const producingRun = await runFor(tx, task, change.runId);
  const machine = (await tx.query('SELECT name FROM devices WHERE id=$1 AND "ownerId"=$2', [producingRun.deviceId, task.userId])).rows[0];
  const branch = typeof producingRun.report?.previewDatabaseBranch === "string" ? producingRun.report.previewDatabaseBranch.trim().slice(0, 500) || null : null;
  const { candidate } = change;
  const candidateId = randomUUID();
  await tx.query(
    'INSERT INTO factory_candidates (id,"taskId",sha,repository,environment,scope,"runId","previewDatabaseBranch","machineName",kind) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    [candidateId, task.id, candidate.sha, candidate.repository, candidate.environment, candidate.scope, change.runId, branch, machine?.name ?? null, 'kind' in candidate ? candidate.kind : 'repository'],
  );
  task.candidateId = candidateId;
  if (!recovering) await tx.query('UPDATE factory_attempts SET "candidateId"=$2 WHERE id=$1', [attempt.id, candidateId]);
}

const answering = (task: FactoryTask) => task.stage === 'execute' && factoryOutcome(task) === 'answer';

/** A question about another task must not close it. Only the original request
 * and its own primary attempts can finish the board item. */
async function completeAnswerIssue(tx: PoolClient, task: FactoryTask, runId: string) {
  if (task.route.sourceEventId !== task.sourceEventId) return;
  const since = await readAnswerIssueStart(tx, task, runId);
  if (since) await completeFactoryIssue(tx, task, since);
}

async function verifyPassedFinish(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: FactoryFinish,
  lifecycle: FactoryLifecycle | undefined,
  run: FinishRun | undefined,
) {
  if (task.stage === "monitor") fail("factoryConsumerGateRequired");
  const answer = answering(task);
  if (run) {
    if (answer && attempt.sessionId !== null && attempt.sessionId !== run.sessionId) fail("factoryRunMismatch");
    attempt.sessionId = run.sessionId;
  }
  const check = task.stage === "review" || task.stage === "verify";
  if (check || ["approval", "publish"].includes(task.stage)) {
    const gate = lifecycle?.gates?.[task.stage as keyof FactoryGates];
    if (!gate || !(await gate(tx, task, attempt, change, run))) fail("factoryConsumerGateRequired");
  }
  // An answer is the current execution's report. It has no candidate to
  // supply the environment, or to send to visual review and handoff.
  if (answer) {
    if (attempt.output.requestEpoch !== task.sourceEventId) fail("factoryStale");
    if (task.candidateId || attempt.candidateId || attempt.stage !== task.stage || attempt.status !== task.status ||
        run?.workspaceId !== task.workspaceId) fail("factoryRunMismatch");
    if (!run?.startedAt || !run.finishedAt || !run.report || !change.evidence.some(ref => ref.kind === "report"))
      fail("factoryEvidenceRequired");
  } else if ((!task.candidateId && task.stage !== "spec") || (!change.evidence.length && task.stage !== 'execute'))
    fail("factoryEvidenceRequired");
  const candidate = task.candidateId
    ? (await tx.query('SELECT * FROM factory_candidates WHERE id=$1 AND "taskId"=$2', [task.candidateId, task.id])).rows[0]
    : undefined;
  const environment = answer && run ? executionEvidenceEnvironment(run.deviceId, answer) : candidate?.environment;
  for (const evidence of change.evidence) {
    if (run && (evidence.runId !== run.id || evidence.sessionId !== run.sessionId))
      fail(check ? "factoryConsumerGateRequired" : "factoryEvidenceMismatch");
    if (evidence.candidateId !== task.candidateId || evidence.sha !== (candidate?.sha ?? null) || (environment != null && evidence.environment !== environment))
      fail("factoryEvidenceMismatch");
  }
  if (!run) return;
  await requireActiveBinding(tx, task, run);
  if (run.status !== "succeeded" || !run.sessionId) fail(check ? "factoryConsumerGateRequired" : "factoryEvidenceRequired");
  if (task.stage === "execute" && (run.stopReason !== 'submitted' || (!answer && !executionMatchesCandidate(run.report, candidate))))
    fail("factoryEvidenceMismatch");
  const db = drizzle(tx);
  const logs = change.evidence.map(({ kind, artifact }) => kind === "log" && artifact.startsWith("run-chunk:")
    ? z.uuid().safeParse(artifact.slice("run-chunk:".length)) : null);
  const chunkIds = logs.flatMap(log => log?.success ? [log.data] : []);
  const captureIds = change.evidence.map(e => captureIdOf(e.artifact)).filter((id): id is string => !!id && z.guid().safeParse(id).success);
  const chunks = chunkIds.length ? await db.select({ id: runChunks.id }).from(runChunks)
    .where(and(eq(runChunks.runId, run.id), inArray(runChunks.id, chunkIds))) : [];
  const captures = captureIds.length ? await db.select({ id: runCaptures.id, kind: runCaptures.kind }).from(runCaptures).where(and(
    inArray(runCaptures.id, captureIds), eq(runCaptures.runId, run.id), eq(runCaptures.userId, task.userId),
    eq(runCaptures.status, "ready"), or(isNull(runCaptures.issueId), eq(runCaptures.issueId, task.issueId)))) : [];
  const found = new Set(chunks.map(row => row.id));
  const media = new Map(captures.map(row => [row.id, row.kind]));
  for (const [index, { kind, artifact }] of change.evidence.entries()) {
    if (kind === "report" && artifact === `run-report:${run.id}` && run.report) continue;
    const log = logs[index];
    if (log && !log.success) fail("factoryInvalid");
    if (log && found.has(log.data.toLowerCase())) continue;
    const id = captureIdOf(artifact);
    if (id && (kind === "screenshot" || kind === "video") && media.get(id) === (kind === "video" ? "video" : "image")) continue;
    fail("factoryArtifactMissing");
  }
  return { runId: run.id, sessionId: run.sessionId, answer, requiresVisualEvidence: task.stage === "execute" && !answer };
}

async function applyFinishChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: FactoryFinish,
  eventId: string,
  lifecycle: FactoryLifecycle | undefined,
  completion?: Completion,
) {
  if (!["pending", "running", "waiting"].includes(task.status) && !(completion && task.status === 'blocked'))
    fail("factoryTransition");
  // Approval, publication and monitoring verify their own receipts. All other
  // passes share the same locked run from the stage gate through artifact checks.
  const needsRun = change.status === "passed" && !["approval", "publish", "monitor"].includes(task.stage);
  const run: FinishRun | undefined = needsRun && attempt.runId ? await lockedRun(tx, task, attempt.runId) : undefined;
  if (!run && attempt.runId) {
    const { rows: [source] } = await tx.query('SELECT "sessionId" FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "issueId"=$3',
      [attempt.runId, task.userId, task.issueId]);
    if (!source && change.status !== "blocked") fail("factoryRunMismatch");
    if (source) attempt.sessionId = source.sessionId;
  }
  if (["review", "verify", "monitor"].includes(task.stage) && ["passed", "failed"].includes(change.status)) {
    if (!attempt.runId || !lifecycle?.independent || !(await lifecycle.independent(tx, task, attempt.runId)))
      fail("factoryIndependentRunRequired");
  }
  if (needsRun && !run) fail("factoryEvidenceRequired");
  const producer = change.status === "passed" ? await verifyPassedFinish(tx, task, attempt, change, lifecycle, run) : undefined;
  task.status = change.status;
  task.reason = change.reason;
  const finishedOutput = { ...attempt.output, ...change.output };
  // Even a successful test report cannot substitute for the current
  // implementation's actual screenshot or recording.
  if (producer?.requiresVisualEvidence && !(await hasFactoryVisualEvidence(tx, task, completion ?? producer))) {
    task.status = 'blocked';
    task.reason = factoryEvidenceBlockReason(FACTORY_VISUAL_EVIDENCE_REQUIRED);
    finishedOutput.evidenceGate = { code: FACTORY_VISUAL_EVIDENCE_REQUIRED, candidateId: task.candidateId, sourceEventId: task.sourceEventId, eventId };
    // Recovery retains the historical attempt's status, session and
    // submitted evidence. Append only the host refusal so the committed
    // snapshot returns 409 and a later ordinary retry has its exact fence.
    if (completion) await tx.query(`UPDATE factory_attempts SET output=COALESCE(output,'{}'::jsonb)||jsonb_build_object('evidenceGate',$2::jsonb) WHERE id=$1`,
      [attempt.id, JSON.stringify(finishedOutput.evidenceGate)]);
  }
  if (task.status === 'passed' && !change.evidence.length) fail('factoryEvidenceRequired');
  if (!completion) await tx.query(
    `UPDATE factory_attempts SET status=$2,reason=$3,"sessionId"=$4,output=$5,evidence=$6,
       "finishedAt"=CASE WHEN $2<>'waiting' THEN clock_timestamp() END WHERE id=$1`,
    [attempt.id, task.status, task.reason, attempt.sessionId, JSON.stringify(finishedOutput), JSON.stringify(change.evidence)],
  );
  if (producer?.answer) await completeAnswerIssue(tx, task, producer.runId);
}

async function applyRetryOrRepairChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: "retry" | "repair" }>,
  eventId: string,
  continuingQuestion: boolean,
  retryingUnfinishedCheck: boolean,
) {
  if (task.stage === "clarify" || (change.action === "retry" && task.stage === "monitor")) fail("factoryTransition");
  // A completed review can lead to repair or human judgment, never a
  // second review of this task. Its authenticated question continuation,
  // or a host-qualified Owner retry without any submitted result, only
  // completes that one review and keeps its exact custody checks.
  if (change.action === 'retry' && task.stage === 'review' && factoryFlowVersion(task) === 2 &&
      !continuingQuestion && !retryingUnfinishedCheck && await factoryReviewPerformed(tx, task)) fail('factoryTransition');
  const pendingQuestion = await tx.query(
    "SELECT id FROM factory_questions WHERE \"taskId\"=$1 AND \"attemptId\"=$2 AND status IN ('open','waiting_user') LIMIT 1",
    [task.id, attempt.id],
  );
  if (pendingQuestion.rows.length) fail("factoryQuestionPending");
  // The blocked question survives deletion of the run. Only owner recovery
  // verifies custody and returns it to answered in this same transaction.
  const strictQuestion = await tx.query(`SELECT 1 FROM factory_questions
    WHERE "taskId"=$1 AND status='blocked' AND "continuationRunId"=$2 LIMIT 1`, [task.id, attempt.runId]);
  if (strictQuestion.rowCount) fail("factoryQuestionContinuationUnavailable");
  const requestedRepair = change.action === 'repair' && task.status === 'pending' && ['review', 'verify', 'approval'].includes(task.stage);
  if (!requestedRepair && !["failed", "blocked", "waiting"].includes(task.status)) fail("factoryTransition");
  if (change.action === "repair" && !["review", "verify", "approval", "monitor"].includes(task.stage)) fail("factoryTransition");
  // A live old run must stop before another attempt can bind work.
  if (attempt.runId) {
    const { rows: [run] } = await tx.query("SELECT status FROM agent_runs WHERE id=$1 FOR UPDATE", [attempt.runId]);
    if (run && !["succeeded", "completed", "failed", "stopped", "cancelled"].includes(run.status)) fail("factoryRunStillActive");
  }
  // Every new repair execution, including Owner HTTP and generic retry,
  // shares this locked cap. A validated question continuation is one
  // execution and cannot be requested by the public change schema.
  if ((change.action === 'repair' || task.stage === 'execute') && !continuingQuestion)
    await checkFactoryRepairBudget(tx, task);
  if (change.action === 'retry' && task.stage === 'approval' && await blockHandoff(tx, task, eventId, 'retry', change.reason)) return;
  // Only repairs and retries of an evidence refusal replace the candidate.
  if (change.action === "repair" || await retryingEvidenceBlockedExecution(tx, task, attempt)) task.candidateId = null;
  await freshAttempt(tx, task, change.action === "repair" ? "execute" : task.stage, change.reason);
}

/** No queues, timers or Harness: just transactional state on the existing application pool. */
export function createFactoryStore(
  pool: Pool,
  authorize: FactoryAuthorize,
  botIdOrGates: string | null | FactoryGates = null,
  lifecycle?: FactoryLifecycle,
) {
  const botId = typeof botIdOrGates === "string" ? botIdOrGates : null;
  if (botIdOrGates && typeof botIdOrGates === "object") lifecycle = { independent: factoryCheckIndependent, ...lifecycle, gates: { ...botIdOrGates, ...lifecycle?.gates } };
  // #191 can enqueue and bind on its already-open transaction. Its caller
  // owns BEGIN/COMMIT/ROLLBACK; an error must roll back the entire dispatch.
  const transaction = <T>(fn: (tx: PoolClient) => Promise<T>, existing?: PoolClient) =>
    withFactoryTransaction(pool, fn, existing);
  /** lock=false is the read-only variant for GETs: same ownership/scope checks, no row locks. */
  async function owned(tx: PoolClient, userId: string, taskId: string, lock = true, readScope: "bot" | "user" = "bot"): Promise<FactoryTask> {
    uuid(taskId);
    const {
      rows: [task],
    } = await tx.query<FactoryTaskRecord>(
      lock
        ? 'SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2 FOR UPDATE'
        : 'SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2',
      [taskId, userId],
    );
    if (!task || !task.issueId || !task.sourceEventId) fail("factoryNotFound");
    const issueTask: FactoryTask = { ...task, issueId: task.issueId, sourceEventId: task.sourceEventId };
    const issue = await lockedIssue(tx, issueTask.issueId, lock && answering(issueTask));
    if (
      (issueTask.botId !== botId && (lock || readScope === "bot")) ||
      !factoryScopeAllows(issueTask, issue) ||
      !(await authorize(userId, issueTask.issueId, tx)) ||
      !(await allowedSource(tx, userId, issueTask.sourceEventId, issueTask, { lock }))
    )
      fail("factoryNotFound");
    return issueTask;
  }
  async function lockedIssue(tx: PoolClient, issueId: string, forUpdate = false) {
    // Answer completion takes task → issue → run before checking successors.
    // Other paths keep a snapshot so sibling writes never upgrade shared locks.
    const { rows: [issue] } = await tx.query<FactoryIssueScope>(`SELECT "userId",scope,"scopeVersion","workspaceId","ownershipState" FROM issues WHERE id=$1 ${forUpdate ? 'FOR UPDATE' : ''}`, [issueId]);
    return issue;
  }
  async function snapshot(
    tx: PoolClient,
    task: FactoryTask,
  ): Promise<FactorySnapshot> {
    // Keep both SELECT statements and native pg types in one round trip.
    const taskId = escapeLiteral(task.id);
    const result: unknown = await tx.query(`SELECT * FROM factory_attempts WHERE "taskId"=${taskId} ORDER BY position;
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
  async function checkDispatchRecovery(tx: PoolClient, value: FactorySnapshot) {
    const { task, attempts, candidates } = value;
    const attempt = attempts.find(row => row.id === task.attemptId);
    if (task.status !== 'blocked' || !['review', 'verify'].includes(task.stage) || !task.candidateId ||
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
    if (task.stage === 'review' && factoryFlowVersion(task) === 2 && await factoryReviewPerformed(tx, task)) return undefined;
    const { rows: [blocked] } = await tx.query(`SELECT
      EXISTS(SELECT 1 FROM factory_questions WHERE "taskId"=$1 AND status NOT IN ('resolved','cancelled','expired','superseded')) AS question,
      EXISTS(SELECT 1 FROM factory_attempts a JOIN agent_runs r ON r.id=a."runId"
        WHERE a."taskId"=$1 AND r.status NOT IN ('succeeded','completed','failed','stopped','cancelled')) AS active`, [task.id]);
    if (blocked.question || blocked.active) return undefined;
    return { binding: { taskId: task.id, revision: task.revision } };
  }
  async function replay(tx: PoolClient, task: FactoryTask, eventId: string, input: object, owner?: 'retry' | 'recheck') {
    // Ordinary receipts may have legacy display fields in binding. A recovery
    // receipt binds the exact Owner input and the original request epoch.
    const { rows: [event] } = await tx.query<{
      result: FactorySnapshot; same: boolean; kind: string | null; epoch: string | null;
    }>(`SELECT result, request->>'kind' AS kind,
        CASE WHEN request->>'kind'='owner_deliverable_snapshot_recovery'
          THEN request#>>'{scope,sourceEventId}' ELSE request->>'sourceEventId' END AS epoch,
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
    if (owner === 'recheck' || (owner === 'retry' && event.kind !== null)) {
      const allowed = owner === 'recheck' ? event.kind === 'owner_candidate_recheck'
        : event.kind && ['owner_check_start_recovery', 'owner_check_submission_recovery',
           'owner_completion_recovery', 'owner_deliverable_snapshot_recovery'].includes(event.kind);
      if (!allowed) fail('factoryReplayMismatch');
      if (event.epoch !== task.sourceEventId) fail('factoryStale');
    } else if ('binding' in input && event.result.task.sourceEventId !== task.sourceEventId) fail('factoryStale');
    return event.result;
  }
  async function beginChange(
    tx: PoolClient, userId: string, eventId: string, input: { binding: FactoryRevisionBinding },
    owner?: 'retry' | 'recheck', lock = true,
  ): Promise<{ result: FactorySnapshot } | { task: FactoryTask }> {
    const task = await owned(tx, userId, input.binding.taskId, lock);
    if (terminal(task)) fail('factoryStopped');
    const result = await replay(tx, task, eventId, input, owner);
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
  async function save(
    tx: PoolClient,
    task: FactoryTask,
    eventId: string,
    request: unknown,
  ) {
    const result = await snapshot(tx, task);
    await tx.query(
      'INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)',
      [task.id, eventId, JSON.stringify(request), JSON.stringify(result)],
    );
    await lifecycle?.onTransition?.(tx, task);
    await factoryChanged(tx, task);
    return result;
  }
  type IssueList<T> = { contractVersion: 1; issueId: string; tasks: T[] };
  async function listIssueTasks(userId: string, issueId: string, anyBot: boolean, publicFlow: false): Promise<IssueList<FactoryTaskSummary>>;
  async function listIssueTasks(userId: string, issueId: string, anyBot: boolean, publicFlow: true): Promise<IssueList<FactoryTaskSummary | FactoryPublicTaskSummary>>;
  async function listIssueTasks(userId: string, issueId: string, anyBot: boolean, publicFlow: boolean): Promise<IssueList<FactoryTaskSummary | FactoryPublicTaskSummary>> {
    uuid(issueId);
    return transaction(async (tx) => {
      if (publicFlow) await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const { rows: [issue] } = await tx.query<FactoryLockedIssue & { content: JSONContent }>(
        `SELECT id,"userId",scope,"scopeVersion","workspaceId","ownershipState",
          jsonb_build_object('type','doc','attrs',content->'attrs') AS content,
          coalesce(content->'attrs'->'mikka',content->'attrs'->'orvilo')->>'deletedAt' IS NOT NULL AS deleted
          FROM issues WHERE id=$1`, [issueId],
      );
      // Preserve both halves of issueForUser's deletion check, including a
      // JSON-null mikka key whose legacy orvilo metadata still has a tombstone.
      if (issue) issue.deleted ||= Boolean(readIssueMetadata(issue.content).deletedAt);
      if (!issue || !(await authorize(userId, issueId, tx, issue))) fail("factoryNotFound");
      // The newest 50 count every task of the issue; the issue's current scope then decides which are listed.
      const { rows } = await tx.query<FactoryTask & { isSkillCandidate: boolean; candidateRunId: string | null; candidateSha: string | null; publication: FactoryPublicationSummary | null; inScope: boolean }>(
        'SELECT t.*, c."runId" AS "candidateRunId", c.sha AS "candidateSha", (SELECT json_build_object(\'id\',p.id,\'approvalId\',p."approvalId",\'status\',p.status,\'action\',p.action,\'target\',p.target,\'createdAt\',p."createdAt",\'finishedAt\',p."finishedAt") FROM factory_publications p WHERE p."taskId"=t.id AND p."candidateId"=t."candidateId" ORDER BY p."createdAt" DESC,p.id DESC LIMIT 1) AS publication, EXISTS (SELECT 1 FROM improvement_skill_candidates s WHERE s."factoryTaskId"=t.id AND s."candidateId"=t."candidateId" AND s."userId"=t."userId") AS "isSkillCandidate", (i."ownershipState"=\'bound\' AND t."workspaceId"=i."workspaceId") AS "inScope" FROM factory_tasks t JOIN issues i ON i.id=t."issueId" LEFT JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id WHERE t."userId"=$1 AND t."issueId"=$2 AND ($4::boolean OR (t."botId" IS NOT DISTINCT FROM $3::uuid AND (i."ownershipState"=\'bound\' AND t."workspaceId"=i."workspaceId"))) ORDER BY t."updatedAt" DESC,t.id DESC LIMIT 50',
        [userId, issueId, botId, anyBot],
      );
      const listed = rows.filter(row => row.inScope && factoryScopeAllows(row, issue));
      // Each task's source message, from its own Bot's chat (or the unscoped chat), in one read.
      const sources = listed.some(row => row.sourceEventId) ? (await tx.query<{ id: string; botId: string | null }>(
        `SELECT e.id,e."botId" FROM coordinator_events e WHERE e.id=ANY($1::uuid[]) AND e."userId"=$2 AND e.kind='user_message' AND (e."issueId" IS NULL OR e."issueId"=$3) AND (e."botId" IS NULL OR EXISTS (SELECT 1 FROM bots b WHERE b.id=e."botId" AND b."ownerId"=$2))`,
        [[...new Set(listed.flatMap(row => row.sourceEventId ? [row.sourceEventId] : []))], userId, issueId],
      )).rows : [];
      const authorized = listed.filter(row => sources.some(source => source.id === row.sourceEventId && source.botId === (row.botId ?? null)));
      const states = await readFactoryFlowStates(tx, publicFlow ? authorized.filter(row => factoryFlowVersion(row) === 2) : []);
      // One issue is one tenant, so the masker is resolved once for the whole
      // list. It runs on the connection this transaction already holds: the
      // masker reads through the global pool, and a second checkout while this
      // transaction waits would starve a small pool. Both the v2 summary and
      // the legacy `reason` use it, so neither path leaks a saved secret.
      // The issue's own tenant, not the first task's: the list is scoped to it
      // by `inScope` below, and reading it from the row we already locked needs
      // no assumption about which task happens to be first.
      const mask = publicFlow
        ? await withDatabaseClient(tx, () => secretMaskerFor({ workspaceId: issue.workspaceId, ownerId: userId }))
        : undefined;
      const tasks: (FactoryTaskSummary | FactoryPublicTaskSummary)[] = [];
      for (const row of authorized) {
        const state = states.get(row.id);
        if (state) {
          tasks.push(publicFactoryTaskSummary(row, state, row, mask));
          continue;
        }
        const { id, issueId, stage, status, revision, attemptId, candidateId, reason, isSkillCandidate, candidateRunId, candidateSha, publication } = row;
        const completionRecovery = (await completedRunForRecovery(tx, row)) || (await retainedDeliverableForRecovery(tx, row)) ? { binding: { taskId: id, revision } } : undefined;
        tasks.push({id,issueId,stage,status,revision,attemptId,candidateId,reason:maskFactoryNote(reason, mask),isSkillCandidate,candidateRunId,candidateSha:candidateSha ?? null,publication:publicationSummary(publication),...(completionRecovery ? { completionRecovery } : {})});
      }
      return { contractVersion: 1 as const, issueId, tasks };
    });
  }
  const store = {
    /** Event-driven recovery after PR evidence was published. It can only
     * consume a host-recorded refusal for this exact candidate and request. */
    async resumeEvidenceHandoff(userId: string, runId: string): Promise<FactorySnapshot | null> {
      uuid(runId);
      return transaction(async tx => {
        const { rows: [bound] } = await tx.query(`SELECT t.id FROM factory_tasks t JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id
          WHERE t."userId"=$1 AND c."runId"=$2 AND t.status='blocked' ORDER BY t.id LIMIT 1`, [userId, runId]);
        if (!bound) return null;
        const task = await owned(tx, userId, bound.id);
        if (task.status !== 'blocked') return null;
        const { rows: [attempt] } = await tx.query<FactoryAttempt>('SELECT * FROM factory_attempts WHERE id=$1 AND "taskId"=$2 FOR UPDATE', [task.attemptId, task.id]);
        const parsed = handoffEvidenceSchema.safeParse(attempt?.output?.handoffEvidence);
        if (!parsed.success) return null;
        const gate = parsed.data;
        if (gate.candidateId !== task.candidateId || gate.sourceEventId !== task.sourceEventId || gate.stage !== task.stage) return null;
        const { rows: [receipt] } = await tx.query('SELECT request,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [task.id, gate.eventId]);
        if (!receipt || receipt.result?.task?.revision !== task.revision || receipt.result?.task?.candidateId !== task.candidateId ||
          receipt.result?.task?.attemptId !== task.attemptId || receipt.result?.task?.status !== 'blocked' ||
          (gate.action === 'snapshot_recovery' ? receipt.request?.kind !== 'owner_deliverable_snapshot_recovery' : receipt.request?.change?.action !== gate.action)) return null;
        if (await factoryHandoffEvidenceError(tx, task)) return snapshot(tx, task);
        if (gate.action === 'retry_publication') await tx.query(`UPDATE factory_attempts SET status='failed',reason=$2,"finishedAt"=clock_timestamp() WHERE id=$1`, [attempt.id, gate.reason]);
        await tx.query(`UPDATE factory_attempts SET output=output-'handoffEvidence' WHERE id=$1`, [attempt.id]);
        await freshAttempt(tx, task, 'approval', gate.reason);
        await revise(tx, task);
        return save(tx, task, factoryEventId('evidence-handoff-resume', `${runId}:${gate.eventId}`), {
          kind: 'evidence_handoff_resumed', refusedEventId: gate.eventId, runId, candidateId: task.candidateId,
        });
      });
    },
    lockTask: (tx: PoolClient, userId: string, taskId: string) => owned(tx, userId, taskId),
    /** Read-only GET paths: ownership/scope checked, nothing locked. */
    readTask: (tx: PoolClient, userId: string, taskId: string) => owned(tx, userId, taskId, false),
    /** Read-only flow projection path: supports both issue-bound and thread-only tasks fail-closed. */
    async readFlowTask(tx: PoolClient, userId: string, taskId: string): Promise<FactoryTaskRecord> {
      uuid(taskId);
      const { rows: [task] } = await tx.query<FactoryTaskRecord>(
        'SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2',
        [taskId, userId],
      );
      if (!task) fail('factoryNotFound');
      if (task.issueId !== null) return owned(tx, userId, taskId, false);
      if (!task.threadId) fail('factoryNotFound');
      return readOwnedThreadFlowTask(tx, userId, botId, { ...task, threadId: task.threadId });
    },
    /** Human question collections span the user's Bots; the actual task's source and issue ACL still apply. */
    readTaskForUser: (tx: PoolClient, userId: string, taskId: string) => owned(tx, userId, taskId, false, "user"),
    async route(userId: string, input: unknown, existing?: PoolClient) {
      const parsed = routeSchema.safeParse(input);
      if (!parsed.success) fail("factoryInvalid");
      const route = parsed.data;
      return transaction(async (tx) => {
        // Owner/issue lock serializes competing routes before a task row exists.
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          JSON.stringify([userId, route.issueId]),
        ]);
        // Replays take task -> issue, like cancellation/dispatch. New routes
        // freeze the issue generation under the same issue lock before INSERT.
        const { rows: [prior] } = await tx.query<FactoryTask>(
          `SELECT t.* FROM factory_tasks t WHERE t."userId"=$1 AND t."issueId"=$2 AND
            (t."sourceEventId"=$3::uuid OR EXISTS(SELECT 1 FROM factory_events e WHERE e."taskId"=t.id
              AND (e.request->>'sourceEventId'=($3::uuid)::text OR e.result->'task'->>'sourceEventId'=($3::uuid)::text))
              OR EXISTS(SELECT 1 FROM coordinator_events s JOIN factory_attempts a ON a."taskId"=t.id
                AND a."runId"::text=s.payload->>'previousRunId'
                WHERE s.id=$3 AND s.payload->>'source'='thread_continuation'))
            ORDER BY (t."sourceEventId"=$3::uuid) DESC,t."createdAt" DESC LIMIT 1 FOR UPDATE OF t`,
          [userId, route.issueId, route.sourceEventId],
        );
        const issue = await lockedIssue(tx, route.issueId);
        if (!issue || issue.ownershipState !== 'bound' || !issue.workspaceId || !(await authorize(userId, route.issueId, tx))) fail("factoryNotFound");
        if (prior && !factoryScopeAllows(prior, issue)) fail("factoryNotFound");
        const source = await allowedSource(tx, userId, route.sourceEventId, { issueId: route.issueId, botId }, { withPayload: true });
        if (!source) fail("factorySourceMismatch");
        const sealed = enforceSourceFactoryExecution(source.payload, route.outcome);
        if (prior) {
          if (prior.botId !== botId) fail("factoryNotFound");
          if (prior.sourceEventId !== route.sourceEventId) {
            if (source.payload?.source !== 'thread_continuation') fail("factoryStale");
            const { advanceFactoryRequest } = await import('./request-epoch');
            return save(tx, await advanceFactoryRequest(tx, prior, route.sourceEventId), route.eventId, route);
          }
          if (terminal(prior)) fail("factoryStopped");
          return (
            (await replay(tx, prior, route.eventId, route)) ??
            fail("factoryRouteExists")
          );
        }
        const effectiveRoute = sealed
          ? { ...route, outcome: sealed.outcome, flowVersion: 2 as const, ...(sealed.readOnly ? { readOnly: true as const } : {}), factoryExecution: sealed.envelope }
          : { ...route, flowVersion: 2 as const };
        const initialStage = routeStage(effectiveRoute);
        const task: FactoryTask = {
          id: randomUUID(),
          userId,
          botId,
          issueId: route.issueId,
          threadId: null,
          workspaceId: issue.workspaceId,
          scopeVersion: issue.scopeVersion,
          sourceEventId: route.sourceEventId,
          route: effectiveRoute,
          stage: initialStage,
          status: initialStage === "clarify" ? "waiting" : "pending",
          revision: 1,
          attemptId: randomUUID(),
          candidateId: null,
          reason: route.rationale,
        };
        // Seed the attempt from the inserted task, including a waiting clarification.
        const db = drizzle(tx);
        const created = db.insert(factoryTasks).values(task).returning().getSQL();
        await db.execute(sql`WITH created AS (${created})
          INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,reason,output)
          SELECT "attemptId",id,stage,1,1,status,reason,jsonb_build_object('requestEpoch',"sourceEventId")
          FROM created`);
        return save(tx, task, route.eventId, route);
      }, existing);
    },
    /** Task-detail GET: read-only, no row locks (BE-16). B8/B9 checks and the B11 header are computed, never stored. */
    async read(userId: string, taskId: string): Promise<FactorySnapshot & Partial<FactoryTaskDetail> & Partial<Record<
      'completionRecovery' | 'checkStartRecovery' | 'checkSubmissionRecovery' | 'checkDispatchRecovery' | 'candidateRecheck', RecoveryHint
    >>> {
      return transaction(async (tx) => {
        const task = await owned(tx, userId, taskId, false);
        const value = await snapshot(tx, task);
        const dispatchRecovery = await checkDispatchRecovery(tx, value);
        const detail = await factoryTaskDetail(tx, task);
        const completion = await completedRunForRecovery(tx, task) || await retainedDeliverableForRecovery(tx, task);
        const check = await checkStartForRecovery(tx, task);
        const binding = { taskId: task.id, revision: task.revision };
        return {
          ...value,
          ...detail,
          ...(completion ? { completionRecovery: { binding } } : {}),
          ...(check?.kind === 'unstarted' ? { checkStartRecovery: { binding } } : {}),
          ...(check?.kind === 'unsubmitted' ? { checkSubmissionRecovery: { binding } } : {}),
          ...(dispatchRecovery ? { checkDispatchRecovery: dispatchRecovery } : {}),
          ...(await candidateRecheckForRecovery(tx, task) ? { candidateRecheck: { binding } } : {}),
        };
      });
    },
    /** Explicit Owner operation, absent from the runtime/model change schema.
     * Append a new independent review without editing any earlier verdict.
     * Its host receipt also pins the subsequent verify to its own old source. */
    async recheckCandidate(userId: string, rawBinding: FactoryBindingInput, eventId: string, reason: string, dispatch?: FactoryCompletionDispatch): Promise<OwnerResult> {
      const binding = revisionBindingSchema.parse(rawBinding);
      uuid(eventId);
      const change = { action: 'recheck', reason: factoryRetrySchema.shape.reason.parse(reason) };
      const input = { binding, change };
      const prepared = await transaction(async tx => {
        const state = await beginChange(tx, userId, eventId, input, 'recheck', false);
        if ('result' in state) return state;
        const recovery = await candidateRecheckForRecovery(tx, state.task);
        if (!recovery) fail('factoryCheckBindingMismatch');
        return { recovery };
      });
      if ('result' in prepared) return prepared;
      if (!dispatch) fail('factoryDispatchAdapterRequired');
      const observed = prepared.recovery;
      await refreshRecheckSource(pool, observed.review);
      await refreshRecheckSource(pool, observed.verify);
      return transaction(async tx => {
        const state = await beginChange(tx, userId, eventId, input, 'recheck');
        if ('result' in state) return state;
        const { task } = state;
        const recovery = await candidateRecheckForRecovery(tx, task, true);
        if (!recovery || recovery.review.run.id !== observed.review.run.id || recovery.verify.run.id !== observed.verify.run.id ||
            !isDeepStrictEqual(recovery.review.selection, observed.review.selection) ||
            !isDeepStrictEqual(recovery.verify.selection, observed.verify.selection)) fail('factoryCheckBindingMismatch');
        if (!isDeepStrictEqual(recovery.question, observed.question)) fail('factoryStale');
        await admitRecheckSource(tx, recovery.review);
        await admitRecheckSource(tx, recovery.verify);
        if (recovery.question && recovery.question.status !== 'expired') {
          const expired = recovery.question.disposition === 'expired';
          const updated = await tx.query(`UPDATE factory_questions SET status=$3,reason=$4,revision=revision+1,"updatedAt"=now()
            WHERE id=$1 AND revision=$2 AND status IN ('open','waiting_user') AND "answerId" IS NULL AND "continuationRunId" IS NULL
              AND "answerSource" IS NULL AND "answerSourceEventId" IS NULL AND "answerFingerprint" IS NULL AND "answeredAt" IS NULL
              AND answer IS NULL AND result IS NULL
              AND CASE WHEN $3='expired' THEN "expiresAt"<=clock_timestamp()
                ELSE "expiresAt" IS NULL OR "expiresAt">clock_timestamp() END`,
            [recovery.question.id, recovery.question.revision, recovery.question.disposition,
              expired ? 'Question expired; continuation is not authorized' : change.reason]);
          if (updated.rowCount !== 1) fail('factoryStale');
        }
        const candidateId = task.candidateId, sourceEventId = task.sourceEventId;
        await freshAttempt(tx, task, 'review', change.reason, eventId);
        await revise(tx, task);
        const { start, final, queued } = await dispatchCheck(tx, task, recovery.review, dispatch);
        const result = await save(tx, final, eventId, { kind: 'owner_candidate_recheck', input, sourceEventId, candidateId,
          reviewAttemptId: final.attemptId, reviewRunId: queued.id,
          sources: { review: { attemptId: recovery.review.attemptId, runId: recovery.review.run.id }, verify: { attemptId: recovery.verify.attemptId, runId: recovery.verify.run.id } },
          questionDisposition: recovery.question ? { id: recovery.question.id, revision: recovery.question.revision,
            fromStatus: recovery.question.status, toStatus: recovery.question.disposition } : null });
        return { result, start };
      }).catch(async error => {
        const { AgentProfileError } = await import('./agent-profile');
        const { AgentProfileAdmissionError } = await import('./profile-admission');
        if (error instanceof AgentProfileError || error instanceof AgentProfileAdmissionError) throw new FactoryError('agentProfileUnavailable', { cause: error });
        throw error;
      });
    },
    /** Owner retry chooses one path under the same task and receipt lock.
     * Only quota refresh and retained VM observation require a second transaction. */
    async retry(userId: string, rawBinding: FactoryBindingInput, eventId: string, reason: string,
      dispatch?: FactoryCompletionDispatch, observe?: ObserveRetainedDeliverable): Promise<OwnerResult> {
      const binding = revisionBindingSchema.parse(rawBinding);
      const input = { binding, change: factoryRetrySchema.parse({ action: 'retry', reason }) };
      uuid(eventId);
      const prepared = await transaction<OwnerResult | { check: FactoryCheckStartRecovery } |
        { scope: RetainedDeliverableScope; observe: ObserveRetainedDeliverable }>(async tx => {
        const state = await beginChange(tx, userId, eventId, input, 'retry');
        if ('result' in state) return state;
        const { task } = state;
        const check = await checkStartForRecovery(tx, task);
        if (check) return { check };
        if (observe) {
          const retained = await retainedDeliverableForRecovery(tx, task);
          if (retained) return { scope: retained.scope, observe };
        }
        const run = await completedRunForRecovery(tx, task, true);
        if (!run) {
          // A denied completion recovery must not fall through to a fresh producer.
          if (task.stage === 'execute' && task.status === 'blocked') {
            const { rows: [attempt] } = await tx.query<FactoryAttempt>(`SELECT a.* FROM factory_attempts a JOIN agent_runs r ON r.id=a."runId"
              WHERE a.id=$1 AND a."taskId"=$2 AND a.output->'watchdog'->>'reasonCode'='recovery_exhausted' AND r.status='succeeded'`, [task.attemptId,task.id]);
            // A consumed completion can itself be refused for missing media.
            // Its exact host receipt permits the ordinary evidence retry to
            // create a fresh producer; an unqualified recovery still fails closed.
            if (attempt && !await retryingEvidenceBlockedExecution(tx, task, attempt)) fail('factoryCompletionRecoveryUnavailable');
          }
          return { result: await transition(tx, task, eventId, input) };
        }
        if (!await factoryRunBotMatches(tx, task, run)) fail('factoryRunMismatch');
        const completion: Completion = { kind: 'completion', task, runId: run.id, sessionId: run.sessionId };
        const current = await completeFactoryExecution(tx, {
          apply: (_owner, binding, id, action) => applyChange(tx, userId, id, parseTransition(binding, id, action), completion),
        }, task, run);
        const start = await dispatch?.(tx, store, current, run);
        const final = await owned(tx, userId, task.id);
        const result = await save(tx, final, eventId, { kind: 'owner_completion_recovery', input, sourceEventId: task.sourceEventId, attemptId: task.attemptId, runId: run.id });
        return { result, start };
      });
      if ('result' in prepared) return prepared;
      if ('check' in prepared) {
        if (!dispatch) fail('factoryDispatchAdapterRequired');
        return retryCheck(userId, eventId, input, prepared.check, dispatch);
      }
      return retryDelivery(userId, eventId, input, prepared.scope, prepared.observe, dispatch);
    },
    /** `anyBot`: every Bot's tasks of the issue (and unscoped ones) in this one read, newest 50 first, as each Bot's store lists them. */
    listForIssue: (userId: string, issueId: string, options: { anyBot?: boolean } = {}) => listIssueTasks(userId, issueId, options.anyBot === true, false),
    /** Coordinator issue context: same batched authorization, with canonical state only for v2 tasks. */
    listPublicForIssue: (userId: string, issueId: string) => listIssueTasks(userId, issueId, false, true),
    /** Hold the task fence before #191 takes its dispatch-key then issue locks. */
    async lockForDispatch(
      userId: string,
      rawBinding: FactoryBinding,
      eventId: string,
      tx: PoolClient,
    ) {
      const parsed = revisionBindingSchema.safeParse(rawBinding);
      if (!parsed.success) fail("factoryInvalid");
      uuid(eventId);
      const binding = parsed.data;
      const task = await owned(tx, userId, binding.taskId);
      if (terminal(task)) fail("factoryStopped");
      if (task.stage === "monitor") fail("factoryTransition");
      const { rows: [prior] } = await tx.query(
        "SELECT result, request->'change' AS change, (request->'binding'->>'taskId'=$3::jsonb->>'taskId' AND request->'binding'->>'revision'=$3::jsonb->>'revision') AS same FROM factory_events WHERE \"taskId\"=$1 AND \"eventId\"=$2",
        [task.id, eventId, JSON.stringify(binding)],
      );
      if (prior) {
        if (!prior.same || prior.change.action !== "bind_run") fail("factoryReplayMismatch");
        const previous = prior.result.task as FactoryTask;
        if (task.revision !== previous.revision || task.attemptId !== previous.attemptId || task.candidateId !== previous.candidateId) fail("factoryStale");
        return previous;
      }
      if (task.revision !== binding.revision) fail("factoryStale");
      if (task.status !== "pending" || !["spec", "execute", "review", "verify"].includes(task.stage)) fail("factoryTransition");
      return task;
    },
    /** Internal answer/recover entry: the existing transaction must already
     * contain a verified answer. Client mutations never receive this authority. */
    async retryQuestion(userId: string, rawBinding: FactoryBindingInput, eventId: string, reason: string, questionId: string, tx: PoolClient): Promise<FactorySnapshot> {
      const binding = revisionBindingSchema.parse(rawBinding);
      uuid(questionId);
      const task = await owned(tx, userId, binding.taskId);
      if (task.revision !== binding.revision) fail('factoryStale');
      const runId = await assertQuestionExecutionRetry(tx, task, questionId);
      const input = parseTransition(binding, eventId, { action: 'retry', reason });
      return applyChange(tx, userId, eventId, input, { kind: 'question', task, runId });
    },
    /** Trusted backend lifecycle actions require installed consumer gates. */
    async apply(userId: string, binding: FactoryBindingInput, eventId: string, change: FactoryChange, existing?: PoolClient): Promise<FactorySnapshot> {
      const input = parseTransition(binding, eventId, change);
      return transaction(tx => applyChange(tx, userId, eventId, input), existing);
    },
  };

  async function applyChange(tx: PoolClient, userId: string, eventId: string, input: Transition, recovery?: Recovery) {
    const state = await beginChange(tx, userId, eventId, input);
    return 'result' in state ? state.result : transition(tx, state.task, eventId, input, recovery);
  }

  /** Only the locked transaction that verified recovery can pass its authority. */
  async function transition(tx: PoolClient, task: FactoryTask, eventId: string, request: Transition, recovery?: Recovery) {
    const { change } = request;
    const { rows: [attempt] } = await tx.query<FactoryAttempt>(
      'SELECT * FROM factory_attempts WHERE id=$1 AND "taskId"=$2 FOR UPDATE',
      [task.attemptId, task.id],
    );
    if (!attempt) fail("factoryAttemptMissing");
    if (recovery?.kind === 'question' && (recovery.task.id !== task.id || recovery.task.attemptId !== attempt.id ||
      recovery.task.sourceEventId !== task.sourceEventId || recovery.runId !== attempt.runId || change.action !== 'retry'))
      fail('factoryQuestionContinuationUnavailable');
    const completion = recovery?.kind === 'completion' ? recovery : undefined;
    if (completion && (completion.task.id !== task.id || completion.task.attemptId !== attempt.id ||
      completion.task.sourceEventId !== task.sourceEventId || completion.runId !== attempt.runId ||
      task.stage !== 'execute' || attempt.status !== 'blocked' ||
      (change.action !== 'candidate' && change.action !== 'advance' && !(change.action === 'finish' && change.status === 'passed'))))
      fail('factoryTransition');
    const check = recovery?.kind === 'unstarted' || recovery?.kind === 'unsubmitted' ? recovery : undefined;
    if (check && (check.taskId !== task.id || check.attemptId !== attempt.id || check.candidateId !== task.candidateId ||
      check.sourceEventId !== task.sourceEventId || check.run.id !== attempt.runId ||
      (check.kind === 'unsubmitted' && (task.stage !== 'review' || factoryFlowVersion(task) !== 2)) ||
      !['review', 'verify'].includes(task.stage) || task.status !== 'blocked' || attempt.status !== 'blocked' || change.action !== 'retry'))
      fail('factoryCheckBindingMismatch');
    if (!["cancel", "revoke"].includes(change.action) && attempt.output?.requestEpoch != null && attempt.output.requestEpoch !== task.sourceEventId)
      fail("factoryStale");
    if (!["resolve", "cancel", "revoke"].includes(change.action) && !lifecycle)
      fail("factoryTransitionUnavailable");
    switch (change.action) {
      case "cancel":
      case "revoke":
        await applyCancelOrRevokeChange(tx, task, attempt, change);
        break;
      case "resolve":
        await applyResolveChange(tx, task, attempt, change);
        break;
      case "adopt_retry":
        await applyAdoptRetryChange(tx, task, attempt, change);
        break;
      case "bind_run":
        await applyBindRunChange(tx, task, attempt, change);
        break;
      case "candidate":
        await applyCandidateChange(tx, task, attempt, change, Boolean(completion));
        break;
      case "finish":
        await applyFinishChange(tx, task, attempt, change, eventId, lifecycle, completion);
        break;
      case "advance":
        if (task.status !== "passed" || change.stage !== await factoryNextStage(tx, task)) fail("factoryTransition");
        if (task.stage === 'spec' && factoryFlowVersion(task) === 2) {
          const approved = await tx.query('SELECT 1 FROM factory_spec_approvals WHERE "taskId"=$1 AND "attemptId"=$2 AND "sourceEventId"=$3 AND "userId"=$4',
            [task.id, task.attemptId, task.sourceEventId, task.userId]);
          if (!approved.rowCount) fail('factory_spec_approval_required');
        }
        if (change.stage === 'approval' && await blockHandoff(tx, task, eventId, 'advance', change.reason, completion)) break;
        await freshAttempt(tx, task, change.stage, change.reason);
        break;
      case "retry_publication":
        if (task.stage !== 'publish' || task.status !== 'pending' || !task.candidateId) fail('factoryTransition');
        if ((await tx.query(`SELECT id FROM factory_publications WHERE id=$1 AND "taskId"=$2 AND "candidateId"=$3 AND status='failed' AND request->'binding'->>'revision'=$4 FOR UPDATE`, [change.publicationId, task.id, task.candidateId, String(task.revision)])).rowCount !== 1)
          fail('factoryPublicationReceiptRequired');
        if (await blockHandoff(tx, task, eventId, 'retry_publication', change.reason)) break;
        await tx.query(`UPDATE factory_attempts SET status='failed',reason=$2,"finishedAt"=clock_timestamp() WHERE id=$1`, [attempt.id, change.reason]);
        await freshAttempt(tx, task, 'approval', change.reason);
        break;
      case "retry":
      case "repair":
        await applyRetryOrRepairChange(
          tx, task, attempt, change, eventId, recovery?.kind === 'question', Boolean(check),
        );
        break;
    }
    await revise(tx, task);
    return save(tx, task, eventId, request);
  }

  async function dispatchCheck(tx: PoolClient, task: FactoryTask, source: FrozenFactoryCheck, dispatch: FactoryCompletionDispatch) {
    const { userId, id, stage, revision, attemptId, candidateId, sourceEventId } = task;
    const start = await dispatch(tx, store, task, source.run, source);
    const final = await owned(tx, userId, id);
    if (!start || final.stage !== stage || final.status !== 'running' || final.revision !== revision + 1 ||
        final.candidateId !== candidateId || final.sourceEventId !== sourceEventId || final.attemptId !== attemptId)
      fail('factoryCheckBindingMismatch');
    const { rows: [queued] } = await tx.query(`SELECT r.*,a.output->'check' AS "checkAssignment" FROM factory_attempts a
    JOIN agent_runs r ON r.id=a."runId" WHERE a.id=$1 AND a."taskId"=$2 AND a.status='running'`, [attemptId, id]);
    if (!queued) fail('factoryCheckBindingMismatch');
    assertRecoveredCheck(source, queued, queued.checkAssignment);
    return { start, final, queued };
  }

  async function retryCheck(userId: string, eventId: string, input: RetryInput, observed: FactoryCheckStartRecovery, dispatch: FactoryCompletionDispatch) {
    const { refreshProfileQuota, AgentProfileAdmissionError } = await import('./profile-admission');
    await refreshProfileQuota(pool, {
      ownerId: userId, workspaceId: observed.run.agentDefinition.executionIdentity.workspaceId,
      agentId: observed.run.agentId, model: observed.selection.model,
      subscriptionBindingId: observed.selection.subscriptionBindingId, selection: observed.selection.agentProfile,
    });
    return transaction(async tx => {
      const state = await beginChange(tx, userId, eventId, input, 'retry');
      if ('result' in state) return state;
      const { task } = state;
      const recovery = await checkStartForRecovery(tx, task, true);
      if (!recovery || recovery.kind !== observed.kind || recovery.run.id !== observed.run.id) fail('factoryCheckBindingMismatch');
      const { id, botId } = recovery.run;
      if (!await factoryRunBotMatches(tx, task, { id, botId })) fail('factoryRunMismatch');
      // Frozen selection skips the resolver, but still participates in the
      // existing final Profile/source and membership checks at real COMMIT.
      registerFactoryProfile(tx,
        { ownerId: userId, workspaceId: recovery.run.agentDefinition.executionIdentity.workspaceId }, recovery.selection.agentProfile);
      const retryId = factoryEventId('owner-check-start-retry', eventId);
      const next = await applyChange(tx, userId, retryId, input, recovery);
      if (next.task.stage !== task.stage || next.task.candidateId !== task.candidateId || next.task.attemptId === task.attemptId ||
          next.task.revision !== input.binding.revision + 1) fail('factoryCheckBindingMismatch');
      const { start, final } = await dispatchCheck(tx, next.task, recovery, dispatch);
      const result = await save(tx, final, eventId, { kind: recovery.kind === 'unsubmitted' ? 'owner_check_submission_recovery' : 'owner_check_start_recovery', input,
        sourceEventId: task.sourceEventId, attemptId: task.attemptId, candidateId: task.candidateId, runId: recovery.run.id });
      return { result, start };
    }).catch(async error => {
      // These known admission refusals are deterministic rollbacks, not an
      // unknown POST outcome. Keep diagnostics on the server; never turn a
      // database/provider failure or an arbitrary 409 into a safe retry claim.
      if (error instanceof AgentProfileAdmissionError) throw new FactoryError('agentProfileUnavailable', { cause: error });
      const { ComputerError } = await import('../computer/store');
      if (error instanceof ComputerError && error.status === 409) {
        if (['Bot subscription unavailable', 'agentProfileUnavailable'].includes(error.message))
          throw new FactoryError('agentProfileUnavailable', { cause: error });
        if (['Bot computer task is unavailable', 'Execution identity or resource unavailable'].includes(error.message))
          throw new FactoryError('factoryCheckHarnessUnavailable', { cause: error });
      }
      throw error;
    });
  }

  async function retryDelivery(userId: string, eventId: string, input: RetryInput, scope: RetainedDeliverableScope,
    observe: ObserveRetainedDeliverable, dispatch?: FactoryCompletionDispatch) {
    const reason = input.change.reason;
    // No task/run locks are held while the host inspects and re-pauses the VM.
    const observation = await observe(scope);
    try {
      uuid(observation.leaseId);
      if (!snapshotMatchesScope(scope, observation.snapshot) ||
        Math.abs(Date.now() - Date.parse(observation.snapshot.observedAt)) > 5 * 60_000) fail('factoryDeliverableSnapshotUnavailable');
      return await transaction(async tx => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${scope.workspaceId}`]);
        const state = await beginChange(tx, userId, eventId, input, 'retry');
        if ('result' in state) return state;
        const { task } = state;
        await tx.query('SELECT id FROM agent_runs WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[scope.producerRunId, scope.machineRunId]]);
        await tx.query('SELECT id FROM factory_questions WHERE id=$1 FOR UPDATE', [scope.questionId]);
        await tx.query('SELECT "runId" FROM run_checkpoints WHERE "runId"=$1 FOR SHARE', [scope.producerRunId]);
        await tx.query('SELECT "runId" FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 FOR UPDATE', [scope.machineRunId, userId]);
        const checked = await retainedDeliverableForRecovery(tx, task, observation.leaseId);
        if (!checked || !isDeepStrictEqual(checked.scope, scope)) fail('factoryDeliverableSnapshotUnavailable');
        const request = { kind: 'owner_deliverable_snapshot_recovery', input, scope: checked.scope };
        // Reject before deriving a new candidate/snapshot receipt. The
        // retained delivery still needs its producer's visual verification.
        if (!await hasFactoryVisualEvidence(tx, task)) {
          task.status = 'blocked';
          task.reason = factoryEvidenceBlockReason(FACTORY_VISUAL_EVIDENCE_REQUIRED);
          await tx.query(`UPDATE factory_attempts SET output=COALESCE(output,'{}'::jsonb)||jsonb_build_object('evidenceGate',$2::jsonb) WHERE id=$1`,
            [task.attemptId,JSON.stringify({code:FACTORY_VISUAL_EVIDENCE_REQUIRED,candidateId:task.candidateId})]);
          await revise(tx, task);
          return { result: await save(tx, task, eventId, request) };
        }
        const candidateId = randomUUID();
        const inserted = await tx.query(`INSERT INTO factory_candidates (id,"taskId",sha,repository,environment,scope,"runId","previewDatabaseBranch","machineName",kind)
          SELECT $1,"taskId",sha,repository,environment,scope,"runId","previewDatabaseBranch","machineName",kind
          FROM factory_candidates WHERE id=$2 AND "taskId"=$3 AND kind='deliverable' AND sha IS NULL RETURNING id`,
        [candidateId, task.candidateId, task.id]);
        if (inserted.rowCount !== 1) fail('factoryDeliverableSnapshotUnavailable');
        task.candidateId = candidateId;
        const next = factoryFlowVersion(task) === 2 && await factoryReviewPerformed(tx, task) ? 'approval' : 'review';
        const handoffBlocked = next === 'approval' && await blockHandoff(tx, task, eventId, 'snapshot_recovery', reason);
        if (!handoffBlocked) await freshAttempt(tx, task, next, reason);
        await revise(tx, task);
        // A changed candidate derives the old check question as superseded.
        // Its row, its failed run, the producer and old receipts stay untouched.
        const snapshotRecovery = { candidateId, snapshot: observation.snapshot };
        const initial = { ...await snapshot(tx, task), snapshotRecovery };
        await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)',
          [task.id, eventId, JSON.stringify(request), JSON.stringify(initial)]);
        // The row lock prevents adoption until COMMIT. Clearing our lease in
        // this transaction lets normal stage admission see a paused source.
        const released = await tx.query(`UPDATE thread_machines SET "workerLeaseId"=NULL,"workerLeaseUntil"=NULL
          WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "sandboxId"=$4 AND "workerLeaseId"=$5 AND "workerLeaseUntil">clock_timestamp() AND state='paused'`,
        [checked.scope.machineRunId, userId, checked.scope.workspaceId, checked.scope.sandboxId, observation.leaseId]);
        if (released.rowCount !== 1) fail('factoryDeliverableSnapshotUnavailable');
        const start = next === 'review' ? await dispatch?.(tx, store, task, checked.review) : undefined;
        const final = await owned(tx, userId, task.id);
        const result = { ...await snapshot(tx, final), snapshotRecovery };
        // Both versions are inside this uncommitted transaction. The one
        // immutable receipt exposed to replays includes the queued review or human handoff.
        await tx.query('UPDATE factory_events SET result=$3 WHERE "taskId"=$1 AND "eventId"=$2', [task.id, eventId, JSON.stringify(result)]);
        await lifecycle?.onTransition?.(tx, final);
        await factoryChanged(tx, final);
        return { result, start };
      });
    } finally {
      // The VM is already paused. A transient lease-release error must not
      // suppress the durable handoff after the task transaction committed.
      try { await observation.release(); }
      catch { console.error(JSON.stringify({ msg: 'factory_deliverable_snapshot_lease_release_failed', taskId: input.binding.taskId })); }
    }
  }

  return store;
}

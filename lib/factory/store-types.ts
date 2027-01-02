import type { RunReport } from '@mikka/protocol/run';
import type { Pool, PoolClient, QueryResult } from 'pg';
import { z } from 'zod';
import type { agentRuns, factoryAttempts, factoryCandidates, factoryTasks } from '../db/schema';
import {
  changeSchema,
  FactoryError,
  factoryOutcome,
  factoryRetrySchema,
  revisionBindingSchema,
  type FactoryBindingInput,
  type FactoryChange,
  type FactoryFinish,
  type FactoryOutcomeResolutionInput,
  type FactoryRevisionBinding,
} from './contract';
import { FACTORY_PUBLIC_EVIDENCE_REQUIRED, FACTORY_VISUAL_EVIDENCE_REQUIRED } from './evidence';
import type { FactoryCheckStartRecovery } from './check-start-recovery';
import type { FactoryIssueScope } from './scope';

export function isSelectResult(value: unknown): value is Pick<QueryResult, 'command' | 'rows'> {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<QueryResult>;
  return result.command === 'SELECT' && Array.isArray(result.rows)
    && result.rows.every(row => row !== null && typeof row === 'object' && !Array.isArray(row));
}

export const evidenceRefusalCodeSchema = z.object({
  code: z.enum([FACTORY_VISUAL_EVIDENCE_REQUIRED, FACTORY_PUBLIC_EVIDENCE_REQUIRED]),
});
export const evidenceBlockBindingSchema = evidenceRefusalCodeSchema.extend({
  eventId: z.uuid(),
  candidateId: z.uuid(),
  sourceEventId: z.uuid(),
});
export const handoffEvidenceSchema = evidenceBlockBindingSchema.extend({
  action: z.enum(['advance', 'retry']),
  stage: z.string(),
  status: z.string(),
  reason: z.string(),
});

type TaskRow = typeof factoryTasks.$inferSelect;
export type FactoryTaskRecord = Omit<TaskRow, 'createdAt' | 'updatedAt' | 'workspaceId' | 'threadId' | 'route'> & {
  workspaceId?: TaskRow['workspaceId'];
  threadId?: TaskRow['threadId'];
  route: Partial<TaskRow['route']> & { factoryExecution?: { entrypoint?: FactoryOutcomeResolutionInput['entrypoint'] } };
};
export type FactoryTask = FactoryTaskRecord & { issueId: string; sourceEventId: string; route: TaskRow['route'] };
export type ThreadFactoryTask = FactoryTaskRecord & { threadId: string };

export interface FactoryPublicationSummary {
  id: string;
  approvalId: string;
  status: 'succeeded';
  action: 'activate_skill';
  target: string;
  /** ISO 8601 UTC, e.g. 2026-10-30T05:00:00.000Z */
  createdAt: string;
  finishedAt: string;
}

export type RecoveryHint = { binding: FactoryRevisionBinding };

export type FactoryTaskSummary = Pick<
  FactoryTask,
  'id' | 'issueId' | 'stage' | 'status' | 'revision' | 'attemptId' | 'candidateId' | 'reason'
> & {
  isSkillCandidate: boolean;
  /** The run that produced the candidate, so acceptance can sit beside its thread. */
  candidateRunId: string | null;
  /** Commit of the current candidate, so a card can tell a stale approval apart without the ledger. */
  candidateSha: string | null;
  /** Completed Skill activation for the current candidate, if any. */
  publication: FactoryPublicationSummary | null;
  /** Host-confirmed completed execution that can enter fresh checks. */
  completionRecovery?: RecoveryHint;
};

export function publicationSummary(row: FactoryPublicationSummary | null): FactoryPublicationSummary | null {
  if (!row) return null;
  return { ...row, createdAt: new Date(row.createdAt).toISOString(), finishedAt: new Date(row.finishedAt).toISOString() };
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

export type Transition = { binding: FactoryRevisionBinding; change: FactoryChange };
export type RetryInput = { binding: FactoryRevisionBinding; change: z.infer<typeof factoryRetrySchema> };
export type OwnerResult = { result: FactorySnapshot; start?: () => Promise<void> };
export type Completion = { kind: 'completion'; task: FactoryTask; runId: string; sessionId: string };
export type Recovery = Completion | { kind: 'question'; task: FactoryTask; runId: string } | FactoryCheckStartRecovery;

export type FinishRun = Pick<
  typeof agentRuns.$inferSelect,
  'id' | 'botId' | 'deviceId' | 'workspaceId' | 'sessionId' | 'status' | 'stopReason' | 'stopRequestedAt' | 'startedAt' | 'finishedAt'
> & { report: RunReport | null };

export type FactoryGate = (
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: FactoryFinish,
  run: FinishRun | undefined,
) => Promise<boolean>;
export type FactoryGates = Partial<Record<'review' | 'approval' | 'publish', FactoryGate>>;

/** Host-installed callbacks run inside the authorized task transaction. */
export interface FactoryLifecycle {
  gates?: FactoryGates;
  onTransition?: (tx: PoolClient, task: FactoryTask) => Promise<void>;
  independent?: (tx: PoolClient, task: FactoryTask, runId: string) => Promise<boolean>;
}

export interface StoreCore {
  pool: Pool;
  botId: string | null;
  authorize: FactoryAuthorize;
  transaction: <T>(fn: (tx: PoolClient) => Promise<T>, existing?: PoolClient) => Promise<T>;
  owned: (
    tx: PoolClient,
    userId: string,
    taskId: string,
    lock?: boolean,
    readScope?: 'bot' | 'user',
    prefetched?: FactoryTaskRecord,
  ) => Promise<FactoryTask>;
  beginChange: (
    tx: PoolClient,
    userId: string,
    eventId: string,
    input: { binding: FactoryRevisionBinding },
    owner?: 'retry',
  ) => Promise<{ result: FactorySnapshot } | { task: FactoryTask }>;
  applyChange: (tx: PoolClient, userId: string, eventId: string, input: Transition, recovery?: Recovery) => Promise<FactorySnapshot>;
  transition: (tx: PoolClient, task: FactoryTask, eventId: string, request: Transition, recovery?: Recovery) => Promise<FactorySnapshot>;
  revise: (tx: PoolClient, task: FactoryTask) => Promise<void>;
  save: (tx: PoolClient, task: FactoryTask, eventId: string, request: unknown) => Promise<FactorySnapshot>;
}

export const terminal = (task: FactoryTask) => task.status === 'cancelled' || task.status === 'revoked';
export const answering = (task: FactoryTask) => task.stage === 'execute' && factoryOutcome(task) === 'answer';

export function fail(code: string): never {
  throw new FactoryError(code);
}

export function uuid(value: string) {
  if (!z.uuid().safeParse(value).success) fail('factoryInvalid');
}

export function parseTransition(rawBinding: FactoryBindingInput, eventId: string, rawChange: FactoryChange): Transition {
  const binding = revisionBindingSchema.safeParse(rawBinding);
  const change = changeSchema.safeParse(rawChange);
  if (!binding.success || !change.success || JSON.stringify(change.data).length > 100_000) fail('factoryInvalid');
  uuid(eventId);
  return { binding: binding.data, change: change.data };
}

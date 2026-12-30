import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PoolClient } from 'pg';
import type { ReviewVerdict } from '@mikka/protocol/run';
import { bots, threads } from '../db/schema';
import type { FactoryTaskRecord } from './store';
import { directTurnOffline } from './direct-turn-sql';
import { issueFactoryTurn, issueTurnState, type ISSUE_TURN_STATES } from './issue-subject-sql';
import { FACTORY_STAGES, factoryOutcome, type FactoryOutcome } from './contract';
import { deriveUserWorkStatus, USER_WORK_STATUSES, userWorkStatusSchema, type UserWorkStatus, type UserWorkStatusRun } from '@/lib/user-work-status';
import { reviewCheckCounts, type ReviewCheckCounts } from '@/lib/github/review-checks';

const dialect = new PgDialect();
export const factoryStagesSql = FACTORY_STAGES.map(stage => dialect.escapeString(stage)).join(',');
// These fragments operate on the same latest, reader- and tenant-bound Factory
// row (t) and its exact candidate in the batch Task and Inbox readers.
export const factorySourceAllowed = dialect.sqlToQuery(sql`(t.stage IN (${sql.raw(factoryStagesSql)}) AND ((t."issueId" IS NOT NULL AND EXISTS(SELECT 1 FROM coordinator_events e WHERE e.id=t."sourceEventId" AND e."userId"=t."userId"
              AND e.kind='user_message' AND e."botId" IS NOT DISTINCT FROM t."botId"
              AND (e."issueId" IS NULL OR e."issueId"=t."issueId")
              AND (t."botId" IS NULL OR EXISTS(SELECT 1 FROM ${bots} b WHERE b.id=t."botId"
                AND b."ownerId"=t."userId" AND b."workspaceId"=t."workspaceId" AND b."archivedAt" IS NULL))))
            OR (t."issueId" IS NULL AND t."threadId" IS NOT NULL AND EXISTS(SELECT 1 FROM ${threads} th WHERE th.id=t."threadId"
              AND th.owner_id=t."userId" AND th.workspace_id=t."workspaceId"
              AND th.issue_id IS NULL AND th.kind='work' AND th.archived_at IS NULL AND th.bot_id IS NOT DISTINCT FROM t."botId"
              AND (t."botId" IS NULL OR EXISTS(SELECT 1 FROM ${bots} b WHERE b.id=t."botId"
                AND b."ownerId"=t."userId" AND b."workspaceId"=t."workspaceId" AND b."archivedAt" IS NULL))))))`).sql
/** All projections use the active candidate and ignore answered or expired questions. */
export const activeFactoryQuestion = `q.stage IN (${factoryStagesSql}) AND q.status IN ('open','waiting_user','blocked')
  AND q."answerId" IS NULL AND (q."expiresAt" IS NULL OR q."expiresAt" > now())`
// Each ledger has at most one active receipt per task and candidate. A merged PR
// is evidence of completion only when GitHub confirms the candidate's exact head.
export const factoryCandidateEvidence = `LEFT JOIN factory_candidates candidate ON candidate.id=t."candidateId" AND candidate."taskId"=t.id
  LEFT JOIN factory_merges m ON m."taskId"=t.id AND m."candidateId"=candidate.id AND m."userId"=t."userId"
    AND m.status='merged' AND candidate.kind='repository'
  LEFT JOIN factory_deliverable_acceptances acceptance ON acceptance."taskId"=t.id AND acceptance."candidateId"=candidate.id
    AND acceptance."userId"=t."userId" AND candidate.kind IN ('report','deliverable')
  CROSS JOIN LATERAL (SELECT (m.sha=candidate.sha AND m."headSha"=m.sha) IS TRUE AS merged,
    acceptance.id IS NOT NULL AS accepted) proof`
export const factoryCompletionFacts = `proof.merged,proof.accepted,
  CASE WHEN m.id IS NULL OR proof.merged THEN NULL
    WHEN m."headSha" IS NULL THEN 'unverified_head' ELSE 'different_head' END AS "mergeIssue"`
export const FACTORY_MERGE_ISSUES = ['different_head', 'unverified_head'] as const
type FactoryMergeIssue = typeof FACTORY_MERGE_ISSUES[number]
export const FACTORY_HANDOFF_STAGES = ['approval', 'publish'] as const

interface FactoryReviewSummary {
  branch: string | null; additions: number | null; deletions: number | null; changedFiles: number | null;
  headSha: string | null; checks: ReviewCheckCounts | null; checksUpdatedAt: string | null;
}
/** Read only the persisted publication. Missing historical metadata stays unknown. */
export function publicReviewSummary(pr: unknown, branch: unknown): FactoryReviewSummary | null {
  if (!pr || typeof pr !== 'object' || Array.isArray(pr)) return null;
  const value = pr as Record<string, unknown>;
  if (typeof value.url !== 'string' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(value.url)) return null;
  const count = (field: string) => typeof value[field] === 'number' && Number.isSafeInteger(value[field]) && value[field] >= 0 ? value[field] : null;
  const headSha = typeof value.headSha === 'string' && /^[a-f0-9]{40,64}$/.test(value.headSha) ? value.headSha : null;
  const checks = reviewCheckCounts(value.reviewChecks, headSha);
  return { branch: typeof value.branch === 'string' ? value.branch : typeof branch === 'string' ? branch : null,
    additions: count('additions'), deletions: count('deletions'), changedFiles: count('changedFiles'), headSha,
    checks: checks.counts, checksUpdatedAt: checks.updatedAt };
}

const FACTORY_PUBLIC_STAGES = ['triage','spec','implement','review','handoff','completed','cancelled'] as const;
export type FactoryPublicStage = typeof FACTORY_PUBLIC_STAGES[number];
export type FactoryNeedsYou = { kind: 'spec_review' | 'question' | 'pr_review' | 'blocked' | 'failed'; since: string; runId?: string };
export type FactoryCompletion = 'merged' | 'accepted' | 'answered' | 'delivered';
export interface FactoryFlowView {
  version: 2; id: string; issueId: string | null; threadId?: string | null; botId: string | null; revision: number;
  stage: FactoryPublicStage; stages: FactoryPublicStage[]; needsYou?: FactoryNeedsYou;
  completion?: FactoryCompletion;
  /** Identifies the pending decision, including a repair handed off without a second review. */
  approvalTarget?: { candidateId: string; attemptId: string };
  workStatus: UserWorkStatus;
  review: { verdict: ReviewVerdict | null; candidateId: string | null; currentCandidateReviewed: boolean; summary: FactoryReviewSummary | null } | null;
  acceptance: { artifactId: string; version: number; runId: string; candidateId: string; counts: Record<string, number>; media: FactoryAcceptanceMedia[] } | null;
  pullRequest: { url: string; state: string; mergeIssue?: FactoryMergeIssue } | null;
}
/** Authenticated media references; public PR share URLs live only in the publication receipt. */
export interface FactoryAcceptanceMedia {
  captureId: string; kind: 'image' | 'video'; url: string; title: string; criterion: string | null; runId: string;
  contentType?: string; size?: number; durationMs?: number | null;
  candidateId?: string; appliesToCurrentCandidate?: boolean;
}
function isHandoffStage(stage: FactoryTaskRecord['stage']): stage is typeof FACTORY_HANDOFF_STAGES[number] {
  return FACTORY_HANDOFF_STAGES.some(value => value === stage)
}

function isThreadEntrypoint(route: unknown): boolean {
  if (!route || typeof route !== 'object' || Array.isArray(route)) return false;
  const exec = (route as Record<string, unknown>).factoryExecution;
  return Boolean(exec && typeof exec === 'object' && !Array.isArray(exec) && (exec as Record<string, unknown>).entrypoint === 'thread');
}

export function publicFactoryStage(stage: FactoryTaskRecord['stage'], status: FactoryTaskRecord['status'], completed: boolean, directAnswer = false): FactoryPublicStage {
  if (status === 'cancelled' || status === 'revoked') return 'cancelled';
  if (completed) return 'completed';
  if (stage === 'clarify' || (stage === 'execute' && directAnswer)) return 'triage';
  return stage === 'execute' ? 'implement' : isHandoffStage(stage) ? 'handoff' : stage;
}
const iso = (value: Date | string) => new Date(value).toISOString();
export type FlowStateEvidence = {
  merged?: boolean;
  mergeIssue?: FactoryMergeIssue | null;
  mergeObservedAt?: Date | string | null;
  accepted?: boolean;
  answered?: boolean;
  outcome?: FactoryOutcome;
  createdAt?: Date | string;
  finishedAt?: Date | string | null;
  questionSince?: Date | string | null;
  turnKind?: (typeof ISSUE_TURN_STATES)[number] | null;
  turnSince?: Date | string | null;
  turnRunId?: string | null;
};

/** Canonical 6-state user work status derived from a Factory task and its public flow state. */
export function factoryWorkStatus(
  task: Pick<FactoryTaskRecord, 'stage' | 'status'>,
  flow: Pick<FactoryFlowView, 'stage' | 'needsYou' | 'completion'>,
  turn?: 'queued' | 'running',
): UserWorkStatus {
  const terminal = flow.stage === 'completed' || flow.stage === 'cancelled';
  const runStatus = turn ?? (task.status === 'running' ? 'running' : task.status === 'pending' ? 'queued' : null);
  const run: UserWorkStatusRun | null = terminal || !runStatus ? null : { status: runStatus, outcome: null };
  const status = userWorkStatusSchema.parse(deriveUserWorkStatus({ factory: flow, ...(run ? { run } : {}) }));
  return USER_WORK_STATUSES.includes(status) ? status : 'waiting';
}

/** Publication stays in Handoff after the owner's decision. */
export function factoryAttentionKind(stage: FactoryTaskRecord['stage'], status: FactoryTaskRecord['status']): FactoryNeedsYou['kind'] | null {
  if (status === 'blocked' || status === 'failed') return status;
  if (stage === 'clarify' && status === 'waiting') return 'question';
  if (stage === 'spec' && status === 'passed') return 'spec_review';
  if (stage === 'approval' && (status === 'pending' || status === 'waiting')) return 'pr_review';
  return null;
}

/** Full detail and batched summaries use the same task state and attention rules. */
export function publicFactoryState(
  task: Pick<FactoryTaskRecord, 'stage' | 'status'> & { issueId?: string | null; route?: unknown },
  evidence: FlowStateEvidence = {},
): Pick<FactoryFlowView, 'stage' | 'needsYou' | 'completion' | 'workStatus'> {
  const outcome = evidence.outcome ?? factoryOutcome(task);
  const answered = task.status === 'passed' && (evidence.answered === true || (outcome === 'answer' &&
    (task.stage === 'execute' || (task.issueId === null && task.stage === 'approval'))));
  const threadDeliverable =
    task.stage === 'execute' && task.status === 'passed' &&
    outcome === 'deliverable' &&
    task.issueId === null &&
    isThreadEntrypoint(task.route);
  const stage = publicFactoryStage(
    task.stage,
    task.status,
    evidence.merged === true || evidence.accepted === true || answered || threadDeliverable,
    task.issueId === null && outcome === 'answer',
  );
  const { turnKind } = evidence;
  const active = turnKind === 'queued' || turnKind === 'running';
  let needsYou: FactoryNeedsYou | undefined;
  if (stage !== 'cancelled' && stage !== 'completed') {
    const workerQuestion = task.stage === 'execute' && task.status === 'waiting' && task.issueId === null && isThreadEntrypoint(task.route);
    const kind = evidence.mergeIssue ? 'blocked' : evidence.questionSince || workerQuestion ? 'question' : factoryAttentionKind(task.stage, task.status);
    const since = kind === 'pr_review' ? evidence.createdAt : evidence.mergeObservedAt ?? evidence.questionSince ?? evidence.finishedAt ?? evidence.createdAt;
    if (kind) needsYou = { kind, since: iso(since ?? new Date()) };
    else if (turnKind && !active && evidence.turnSince) {
      needsYou = { kind: turnKind, since: iso(evidence.turnSince) };
      if (evidence.turnRunId) needsYou.runId = evidence.turnRunId;
    }
  }
  const completion: FactoryCompletion | undefined = stage === 'completed'
    ? (evidence.accepted === true ? 'accepted' : evidence.merged === true ? 'merged' : answered ? 'answered' : threadDeliverable ? 'delivered' : undefined)
    : undefined;
  const flow = { stage, ...(needsYou ? { needsYou } : {}), ...(completion ? { completion } : {}) };
  return { ...flow, workStatus: factoryWorkStatus(task, flow, active ? turnKind : undefined) };
}

const turnFacts = `${issueTurnState} AS "turnKind", turn.id AS "turnRunId", turn."updatedAt" AS "turnSince"`

/** One evidence read for an already-authorized issue list, never a detail read per task. */
export async function readFactoryFlowStates(tx: Pick<PoolClient, 'query'>, tasks: readonly (Pick<FactoryTaskRecord, 'id' | 'stage' | 'status'> & { issueId?: string | null; route?: unknown })[]) {
  if (!tasks.length) return new Map<string, Pick<FactoryFlowView, 'stage' | 'needsYou' | 'completion' | 'workStatus'>>();
  const { rows } = await tx.query<FlowStateEvidence & { id: string; issueId: string | null; route?: unknown; offline: boolean }>(`SELECT t.id,t."issueId",t.route,current."createdAt",current."finishedAt",q."updatedAt" AS "questionSince",
    (${directTurnOffline}) AS offline, ${turnFacts},
    ${factoryCompletionFacts},m."finishedAt" AS "mergeObservedAt"
    FROM factory_tasks t LEFT JOIN factory_attempts current ON current.id=t."attemptId" AND current."taskId"=t.id
    ${issueFactoryTurn}
    ${factoryCandidateEvidence}
    LEFT JOIN LATERAL (SELECT "updatedAt" FROM factory_questions q WHERE q."taskId"=t.id AND q."userId"=t."userId"
      AND q."candidateId" IS NOT DISTINCT FROM t."candidateId" AND ${activeFactoryQuestion} ORDER BY q."updatedAt",q.id LIMIT 1) q ON true
    WHERE t.id=ANY($1::uuid[])`, [tasks.map(task => task.id)]);
  const evidence = new Map(rows.map(row => [row.id, row]));
  return new Map(tasks.map(task => {
    const row = evidence.get(task.id);
    const mergedTask = {
      ...task,
      status: row?.offline ? 'blocked' as const : task.status,
      ...(task.route === undefined && row?.route !== undefined ? { route: row.route } : {}),
      ...(task.issueId === undefined && row !== undefined ? { issueId: row.issueId } : {}),
    };
    return [task.id, publicFactoryState(mergedTask, row)];
  }));
}

/** Caller has performed the canonical owner/Bot/source/issue or thread check. No report, transcript or run prompt is read. */
export async function readFactoryFlow(tx: Pick<PoolClient, 'query'>, task: FactoryTaskRecord): Promise<FactoryFlowView> {
  const identity = {
    version: 2 as const,
    id: task.id,
    issueId: task.issueId,
    ...(task.threadId ? { threadId: task.threadId } : {}),
    botId: task.botId,
    revision: task.revision,
  };
  // Only the direct turn is visible. Never reuse a prior candidate or acceptance receipt.
  const outcome = factoryOutcome(task);
  const direct = task.issueId === null && (task.stage === 'clarify' || task.stage === 'execute') && isThreadEntrypoint(task.route);
  if (outcome === 'answer' || direct) {
    const [state] = (await readFactoryFlowStates(tx, [task])).values();
    const stages: FactoryPublicStage[] = ['triage'];
    // A dispatched worker visited implementation even when its result is text.
    if (task.stage === 'execute' && (!direct || outcome === 'deliverable' || task.route.eventId)) stages.push('implement');
    if (task.stage === 'approval' && state.completion === 'answered') stages.push('handoff');
    if (!stages.includes(state.stage)) stages.push(state.stage);
    return { ...identity, ...state, stages,
      review: null, acceptance: null, pullRequest: null };
  }
  const { rows: [row] } = await tx.query(`SELECT current."createdAt",current."finishedAt",${turnFacts},
    q."updatedAt" AS "questionSince", report."artifactId",report."candidateId" AS "reportCandidateId",report."runId" AS "reportRunId",report.counts,report.media,report_version.version AS "latestVersion",
    review."candidateId" AS "reviewCandidateId",review.output->'completion'->>'reviewVerdict' AS verdict,
    publication."pullRequest" AS "reviewPublication",publication.branch AS "publicationBranch",
    CASE WHEN publication."pullRequest" IS NULL THEN NULL ELSE jsonb_build_object('url',left(publication."pullRequest"->>'url',2000),'state',
      CASE WHEN lower(rtrim(m."pullRequestUrl",'/'))=lower(rtrim(publication."pullRequest"->>'url','/')) THEN 'merged'
      ELSE coalesce((SELECT e->>'state' FROM jsonb_array_elements(coalesce(i.content #> '{attrs,mikka,pullRequests}','[]'::jsonb)) e
        WHERE lower(rtrim(e->>'url','/'))=lower(rtrim(publication."pullRequest"->>'url','/')) LIMIT 1), publication."pullRequest"->>'state') END) END AS "pullRequest",
    ${factoryCompletionFacts},m."finishedAt" AS "mergeObservedAt"
    FROM factory_attempts current
    JOIN factory_tasks t ON t.id=current."taskId" AND t."userId"=$2
    ${issueFactoryTurn}
    LEFT JOIN LATERAL (SELECT "updatedAt" FROM factory_questions q WHERE q."taskId"=$1 AND q."userId"=$2
      AND q."candidateId" IS NOT DISTINCT FROM $3 AND ${activeFactoryQuestion} ORDER BY q."updatedAt",q.id LIMIT 1) q ON true
    LEFT JOIN factory_acceptance_artifacts report ON report."taskId"=$1 AND report."candidateId"=$3
    LEFT JOIN artifacts a ON a.id=report."artifactId" AND a."userId"=$2
    LEFT JOIN artifact_versions report_version ON report_version."artifactId"=a.id AND report_version.version=a."latestVersion" AND report_version.sha256=report.sha256
    LEFT JOIN LATERAL (SELECT "candidateId",output FROM factory_attempts WHERE "taskId"=$1 AND stage='review' AND "runId" IS NOT NULL AND status IN ('passed','failed','blocked','waiting') ORDER BY position DESC LIMIT 1) review ON true
    ${factoryCandidateEvidence}
    LEFT JOIN run_publications publication ON publication."runId"=candidate."runId" AND publication."userId"=$2
    LEFT JOIN issues i ON i.id=$5 AND i."userId"=$2
    WHERE current.id=$4 AND current."taskId"=$1 AND t."candidateId" IS NOT DISTINCT FROM $3 LIMIT 1`, [task.id,task.userId,task.candidateId,task.attemptId,task.issueId]);
  const state = publicFactoryState(task, row);
  const { stage } = state;
  const { rows: history } = await tx.query<{ stage: FactoryTaskRecord['stage'] }>(`SELECT stage,min(position) AS position FROM factory_attempts
    WHERE "taskId"=$1 AND stage IN (${factoryStagesSql}) AND ("runId" IS NOT NULL OR id=$2 OR stage IN ('approval','publish')
      OR (stage='clarify' AND (status='waiting' OR output ? 'resolution' OR output ? 'unresolved')))
    GROUP BY stage ORDER BY min(position) LIMIT 8`,[task.id,task.attemptId]);
  const stages = [...new Set(history.map(a => publicFactoryStage(a.stage, 'pending', false)))];
  if (!stages.includes(stage)) stages.push(stage);
  const verdict = ['passed','changes_requested','needs_judgment'].includes(row?.verdict) ? row.verdict as ReviewVerdict : null;
  const summary = publicReviewSummary(row?.reviewPublication, row?.publicationBranch);
  return { ...identity, ...state, stages,
    ...(state.needsYou?.kind === 'pr_review' && task.stage === 'approval' && task.candidateId
      ? { approvalTarget: { candidateId: task.candidateId, attemptId: task.attemptId } } : {}),
    review: row?.reviewCandidateId || summary ? { verdict, candidateId: row?.reviewCandidateId ?? null, currentCandidateReviewed: Boolean(row?.reviewCandidateId && row.reviewCandidateId === task.candidateId), summary } : null,
    acceptance: row?.artifactId && row.latestVersion ? { artifactId: row.artifactId, version: row.latestVersion, runId: row.reportRunId,
      candidateId: row.reportCandidateId, counts: row.counts, media: row.media } : null,
    pullRequest: row?.pullRequest && row.mergeIssue ? { ...row.pullRequest, mergeIssue: row.mergeIssue } : row?.pullRequest ?? null };
}

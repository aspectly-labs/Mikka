import type { PoolClient } from 'pg';
import { latestSkillAssessment, recordedSkillAssessment } from '../self-improvement/evaluation-comparison';
import type { ReviewVerdict } from '@mikka/protocol/run';
import type { FactoryTask } from './store';
import { factoryOutcome, type FactoryOutcome } from './contract';
import { deriveUserWorkStatus, USER_WORK_STATUSES, userWorkStatusSchema, type UserWorkStatus, type UserWorkStatusRun } from '@/lib/user-work-status';
import { reviewCheckCounts, type ReviewCheckCounts } from '@/lib/github/review-checks';

// These fragments operate on the same latest, reader- and tenant-bound Factory
// row (t) and its exact candidate in the batch Task and Inbox readers.
export const factorySourceAllowed = `EXISTS(SELECT 1 FROM coordinator_events e WHERE e.id=t."sourceEventId" AND e."userId"=t."userId"
              AND e.kind='user_message' AND e."botId" IS NOT DISTINCT FROM t."botId"
              AND (e."issueId" IS NULL OR e."issueId"=t."issueId")
              AND (t."botId" IS NULL OR EXISTS(SELECT 1 FROM bots b WHERE b.id=t."botId"
                AND b."ownerId"=t."userId" AND b."workspaceId"=t."workspaceId")))`
export const factoryMerged = `EXISTS(SELECT 1 FROM factory_merges m WHERE m."taskId"=t.id AND m."candidateId"=t."candidateId" AND m."userId"=t."userId" AND m.status='merged' AND candidate.kind='repository')`
export const factoryAccepted = `EXISTS(SELECT 1 FROM factory_deliverable_acceptances a WHERE a."taskId"=t.id AND a."candidateId"=t."candidateId" AND a."userId"=t."userId" AND candidate.kind IN ('report','deliverable'))`
/** The write owner validates and commits this exact receipt + task transition atomically. A past candidate or new retry is not completion. */
export const factorySkillActivatedAt = `(SELECT p."finishedAt" FROM factory_publications p JOIN factory_approvals a ON a.id=p."approvalId" AND a."taskId"=p."taskId" AND a."candidateId"=p."candidateId"
  WHERE t.stage='publish' AND t.status='passed' AND p."taskId"=t.id AND p."candidateId"=t."candidateId" AND a."userId"=t."userId" AND a."publishAttemptId"=t."attemptId"
    AND p.status='succeeded' AND p.action='activate_skill' AND p.target='mikka-builtin:run-report' AND p.receipt#>>'{verifiedTarget,operationId}'=p.id::text LIMIT 1)`
/** Only the original automatic review is settled. A user-owned review, another
 * open PR, a changed/unknown head or a new producer remains real work. This is
 * read-only: neither the issue status nor GitHub's still-open PR is rewritten.
 * Caller selects the authorized current t, its candidate, and its bound issue i. */
export const factorySkillReviewSettled = `CASE WHEN ${factorySkillActivatedAt} IS NULL THEN false ELSE (
  SELECT NOT EXISTS (SELECT 1 FROM task_pull_links l WHERE l."issueId"=i.id AND l.receipt->>'state' IN ('open','draft')
      AND l.url IS DISTINCT FROM rtrim(p."pullRequest"->>'url','/'))
    AND COALESCE((SELECT CASE WHEN v.status<>i.status THEN false
      WHEN v.status='review' THEN prev.revision IS NOT NULL AND v.actor_type='system' AND v.actor_id='run-result'
        AND EXISTS (SELECT 1 FROM mikka_task_pull_rows(v.content) l WHERE l.url=rtrim(p."pullRequest"->>'url','/')
          AND NOT EXISTS (SELECT 1 FROM mikka_task_pull_rows(prev.content) prior WHERE prior.url=l.url))
      ELSE v.actor_type<>'user' OR v."createdAt"<=t."createdAt" END
      FROM issue_versions v LEFT JOIN issue_versions prev ON prev."issueId"=v."issueId" AND prev.revision=v.revision-1
      WHERE v."issueId"=i.id AND v.status IS DISTINCT FROM prev.status ORDER BY v.revision DESC LIMIT 1),i.status<>'review')
  FROM (VALUES(1)) AS anchor(n)
  LEFT JOIN run_publications p ON p."runId"=candidate."runId" AND p."userId"=t."userId" AND p."issueId"=i.id
    AND p.status='published' AND p."pullRequest"->>'headSha'=candidate.sha AND p."errorCode" IS NULL
    AND NOT EXISTS (SELECT 1 FROM run_publications newer WHERE newer."issueId"=i.id AND newer.status='published'
      AND (newer."createdAt",newer."runId")>(p."createdAt",p."runId")
      AND rtrim(newer."pullRequest"->>'url','/')=rtrim(p."pullRequest"->>'url','/'))
) END`
export const FACTORY_HANDOFF_STAGES = ['approval', 'publish', 'monitor'] as const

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
export type FactoryNeedsYou = { kind: 'spec_review' | 'question' | 'pr_review' | 'blocked' | 'failed'; since: string };
export type FactoryCompletion = 'merged' | 'accepted' | 'answered';
/** A projection of the existing skill registry / publication, never write authority. */
type FactorySkillHandoff =
  | { kind: 'activate'; candidate: { sha: string; repository: string; environment: string; scope: string } }
  | { kind: 'resume'; approvalId: string; eventId: string; targetEnvironment: 'preview' | 'production' }
  | { kind: 'assessment_pending' | 'assessment_not_passed' | 'read_only' }
  | { kind: 'activated'; at: string };
export interface FactoryFlowView {
  version: 2; id: string; issueId: string; botId: string | null; revision: number;
  stage: FactoryPublicStage; stages: FactoryPublicStage[]; needsYou?: FactoryNeedsYou;
  completion?: FactoryCompletion;
  skillHandoff?: FactorySkillHandoff;
  workStatus: UserWorkStatus;
  review: { verdict: ReviewVerdict | null; candidateId: string | null; currentCandidateReviewed: boolean; summary: FactoryReviewSummary | null } | null;
  acceptance: { artifactId: string; version: number; runId: string; candidateId: string; counts: Record<string, number>; media: FactoryAcceptanceMedia[] } | null;
  pullRequest: { url: string; state: string } | null;
}
/** Authenticated media references; public PR share URLs live only in the publication receipt. */
export interface FactoryAcceptanceMedia {
  captureId: string; kind: 'image' | 'video'; url: string; title: string; criterion: string | null; runId: string;
  contentType?: string; size?: number; durationMs?: number | null;
  candidateId?: string; appliesToCurrentCandidate?: boolean;
}
function isHandoffStage(stage: FactoryTask['stage']): stage is typeof FACTORY_HANDOFF_STAGES[number] {
  return FACTORY_HANDOFF_STAGES.some(value => value === stage)
}

export function publicFactoryStage(stage: FactoryTask['stage'], status: FactoryTask['status'], merged: boolean): FactoryPublicStage {
  if (status === 'cancelled' || status === 'revoked') return 'cancelled';
  if (merged) return 'completed';
  return stage === 'clarify' ? 'triage' : stage === 'execute' || stage === 'verify' ? 'implement' :
    isHandoffStage(stage) ? 'handoff' : stage;
}
const iso = (value: Date | string) => new Date(value).toISOString();
export type FlowStateEvidence = {
  merged?: boolean;
  accepted?: boolean;
  answered?: boolean;
  activatedAt?: Date | string | null;
  outcome?: FactoryOutcome;
  createdAt?: Date | string;
  finishedAt?: Date | string | null;
  questionSince?: Date | string | null;
};

/** Canonical 6-state user work status derived from a Factory task and its public flow state. */
export function factoryWorkStatus(
  task: Pick<FactoryTask, 'stage' | 'status'>,
  flow: Pick<FactoryFlowView, 'stage' | 'needsYou' | 'completion'>,
): UserWorkStatus {
  const terminal = flow.stage === 'completed' || flow.stage === 'cancelled';
  const run: UserWorkStatusRun | null = terminal
    ? null
    : task.status === 'running'
      ? { status: 'running', outcome: null }
      : task.status === 'pending'
        ? { status: 'queued', outcome: null }
        : null;
  const status = userWorkStatusSchema.parse(deriveUserWorkStatus({ factory: flow, ...(run ? { run } : {}) }));
  return USER_WORK_STATUSES.includes(status) ? status : 'waiting';
}

/** Full detail and batched summaries use the same task state and attention rules. */
export function publicFactoryState(
  task: Pick<FactoryTask, 'stage' | 'status'> & { route?: unknown },
  evidence: FlowStateEvidence = {},
): Pick<FactoryFlowView, 'stage' | 'needsYou' | 'completion' | 'workStatus'> {
  const outcome = evidence.outcome ?? (task.route !== undefined ? factoryOutcome(task) : undefined);
  const answered = task.status === 'passed' && (evidence.answered === true || (outcome === 'answer' && task.stage === 'execute'));
  const stage = publicFactoryStage(task.stage, task.status, evidence.merged === true || evidence.accepted === true || !!evidence.activatedAt || answered);
  let needsYou: FactoryNeedsYou | undefined;
  const since = iso(evidence.finishedAt ?? evidence.createdAt ?? new Date());
  if (stage !== 'cancelled' && stage !== 'completed') {
    if (evidence.questionSince) needsYou = { kind: 'question', since: iso(evidence.questionSince) };
    else if (task.status === 'failed') needsYou = { kind: 'failed', since };
    else if (task.status === 'blocked') needsYou = { kind: 'blocked', since };
    else if (task.stage === 'clarify' && task.status === 'waiting') needsYou = { kind: 'question', since };
    else if (task.stage === 'spec' && task.status === 'passed') needsYou = { kind: 'spec_review', since };
    else if (stage === 'handoff') needsYou = { kind: 'pr_review', since: iso(evidence.createdAt ?? new Date()) };
  }
  const completion: FactoryCompletion | undefined = stage === 'completed'
    ? (evidence.accepted === true ? 'accepted' : evidence.merged === true ? 'merged' : answered ? 'answered' : undefined)
    : undefined;
  const flow = { stage, ...(needsYou ? { needsYou } : {}), ...(completion ? { completion } : {}) };
  return { ...flow, workStatus: factoryWorkStatus(task, flow) };
}

/** One evidence read for an already-authorized issue list, never a detail read per task. */
export async function readFactoryFlowStates(tx: Pick<PoolClient, 'query'>, tasks: readonly (Pick<FactoryTask, 'id' | 'stage' | 'status'> & { route?: unknown })[]) {
  if (!tasks.length) return new Map<string, Pick<FactoryFlowView, 'stage' | 'needsYou' | 'completion' | 'workStatus'>>();
  const { rows } = await tx.query<FlowStateEvidence & { id: string; route?: unknown }>(`SELECT t.id,t.route,current."createdAt",current."finishedAt",q."updatedAt" AS "questionSince",
    ${factoryMerged} AS merged,
    ${factoryAccepted} AS accepted, ${factorySkillActivatedAt} AS "activatedAt"
    FROM factory_tasks t LEFT JOIN factory_attempts current ON current.id=t."attemptId" AND current."taskId"=t.id
    LEFT JOIN factory_candidates candidate ON candidate.id=t."candidateId" AND candidate."taskId"=t.id
    LEFT JOIN LATERAL (SELECT "updatedAt" FROM factory_questions WHERE "taskId"=t.id AND "userId"=t."userId" AND status='waiting_user' ORDER BY "updatedAt",id LIMIT 1) q ON true
    WHERE t.id=ANY($1::uuid[])`, [tasks.map(task => task.id)]);
  const evidence = new Map(rows.map(row => [row.id, row]));
  return new Map(tasks.map(task => {
    const row = evidence.get(task.id);
    const taskWithRoute = task.route !== undefined ? task : (row?.route !== undefined ? { ...task, route: row.route } : task);
    return [task.id, publicFactoryState(taskWithRoute, row)];
  }));
}

/** Caller has performed the canonical owner/Bot/source/issue check. No report, transcript or run prompt is read. */
export async function readFactoryFlow(tx: Pick<PoolClient, 'query'>, task: FactoryTask): Promise<FactoryFlowView> {
  const { rows: [row] } = await tx.query(`SELECT current."createdAt",current."finishedAt",
    q."updatedAt" AS "questionSince", report."artifactId",report."candidateId" AS "reportCandidateId",report."runId" AS "reportRunId",report.counts,report.media,report_version.version AS "latestVersion",
    review."candidateId" AS "reviewCandidateId",review.output->'completion'->>'reviewVerdict' AS verdict,
    assessment.id AS "assessmentId", assessment.result AS "assessmentResult", assessment.digest AS "assessmentDigest", ${factorySkillActivatedAt} AS "activatedAt",
    CASE
      WHEN current.stage='approval' AND current.status IN ('pending','waiting') AND skill."versionId" IS NOT NULL THEN
        jsonb_build_object('kind','activate','candidate',jsonb_build_object('sha',candidate.sha,'repository',candidate.repository,'environment',candidate.environment,'scope',candidate.scope))
      WHEN current.stage='publish' AND current.status='pending' AND activation.status IN ('reserved','uncertain')
        AND activation."publishRevision"=$6 AND activation."revokedAt" IS NULL THEN
        jsonb_build_object('kind','resume','approvalId',activation."approvalId",'eventId',activation."eventId",'targetEnvironment',activation."targetEnvironment")
      WHEN current.stage IN ('approval','publish') AND (skill."versionId" IS NOT NULL OR activation."approvalId" IS NOT NULL)
        THEN jsonb_build_object('kind','read_only')
    END AS "skillHandoff",
    publication."pullRequest" AS "reviewPublication",publication.branch AS "publicationBranch",
    CASE WHEN publication."pullRequest" IS NULL THEN NULL ELSE jsonb_build_object('url',left(publication."pullRequest"->>'url',2000),'state',
      coalesce((SELECT e->>'state' FROM jsonb_array_elements(coalesce(i.content #> '{attrs,mikka,pullRequests}','[]'::jsonb)) e
        WHERE lower(rtrim(e->>'url','/'))=lower(rtrim(publication."pullRequest"->>'url','/')) LIMIT 1), publication."pullRequest"->>'state')) END AS "pullRequest",
    ${factoryMerged} AS merged, ${factoryAccepted} AS accepted
    FROM factory_tasks t JOIN factory_attempts current ON t."attemptId"=current.id AND t.id=current."taskId"
    LEFT JOIN LATERAL (SELECT "updatedAt" FROM factory_questions WHERE "taskId"=$1 AND "userId"=$2 AND status='waiting_user' ORDER BY "updatedAt",id LIMIT 1) q ON true
    LEFT JOIN factory_acceptance_artifacts report ON report."taskId"=$1 AND report."candidateId"=$3
    LEFT JOIN artifacts a ON a.id=report."artifactId" AND a."userId"=$2
    LEFT JOIN artifact_versions report_version ON report_version."artifactId"=a.id AND report_version.version=a."latestVersion" AND report_version.sha256=report.sha256
    LEFT JOIN LATERAL (SELECT "candidateId",output FROM factory_attempts WHERE "taskId"=$1 AND stage='review' AND "runId" IS NOT NULL AND status IN ('passed','failed','blocked','waiting') ORDER BY position DESC LIMIT 1) review ON true
    LEFT JOIN factory_candidates candidate ON candidate.id=$3 AND candidate."taskId"=$1
    LEFT JOIN improvement_skill_candidates skill ON current.stage IN ('approval','publish') AND skill."factoryTaskId"=$1 AND skill."candidateId"=$3 AND skill."userId"=$2 AND skill."issueId"=$5
    LEFT JOIN LATERAL (${latestSkillAssessment}) assessment ON current.stage='approval' AND current.status IN ('pending','waiting') AND skill."versionId" IS NOT NULL
    LEFT JOIN LATERAL (SELECT p.status,p."approvalId",p."eventId",p.request->>'targetEnvironment' AS "targetEnvironment",a."publishRevision",a."revokedAt"
      FROM factory_publications p JOIN factory_approvals a ON a.id=p."approvalId" AND a."taskId"=p."taskId" AND a."candidateId"=p."candidateId" AND a."userId"=$2
      WHERE current.stage='publish' AND a."publishAttemptId"=current.id AND p."taskId"=$1 AND p."candidateId"=$3 AND p.action='activate_skill'
        AND p.target='mikka-builtin:run-report' AND p.request->>'targetEnvironment' IN ('preview','production')
      ORDER BY p."createdAt" DESC,p.id LIMIT 1) activation ON true
    LEFT JOIN run_publications publication ON publication."runId"=candidate."runId" AND publication."userId"=$2
    LEFT JOIN issues i ON i.id=$5 AND i."userId"=$2
    WHERE current.id=$4 AND current."taskId"=$1 LIMIT 1`, [task.id,task.userId,task.candidateId,task.attemptId,task.issueId,task.revision]);
  const assessment = recordedSkillAssessment(row?.assessmentId ? {result:row.assessmentResult,digest:row.assessmentDigest} : null);
  const skillHandoff: FactorySkillHandoff | undefined = row?.activatedAt ? {kind:'activated',at:iso(row.activatedAt)} : row?.skillHandoff?.kind === 'activate' && !(assessment?.passed && assessment.evaluationId===row.assessmentId && assessment.scope.factoryTaskId===task.id && assessment.scope.candidateId===task.candidateId)
    ? {kind:row.assessmentId ? 'assessment_not_passed' : 'assessment_pending'} : row?.skillHandoff;
  const state = publicFactoryState(task, row);
  const { stage } = state;
  const { rows: history } = await tx.query<{ stage: FactoryTask['stage'] }>(`SELECT stage,min(position) AS position FROM factory_attempts
    WHERE "taskId"=$1 AND ("runId" IS NOT NULL OR id=$2 OR stage IN ('approval','publish','monitor')
      OR (stage='clarify' AND (status='waiting' OR output ? 'resolution' OR output ? 'unresolved')))
    GROUP BY stage ORDER BY min(position) LIMIT 8`,[task.id,task.attemptId]);
  const stages = [...new Set(history.map(a => publicFactoryStage(a.stage, 'pending', false)))];
  if (!stages.includes(stage)) stages.push(stage);
  const verdict = ['passed','changes_requested','needs_judgment'].includes(row?.verdict) ? row.verdict as ReviewVerdict : null;
  const summary = publicReviewSummary(row?.reviewPublication, row?.publicationBranch);
  return { version: 2, id: task.id, issueId: task.issueId, botId: task.botId, revision: task.revision, ...state, stages,
    ...(skillHandoff ? {skillHandoff} : {}),
    review: row?.reviewCandidateId || summary ? { verdict, candidateId: row?.reviewCandidateId ?? null, currentCandidateReviewed: Boolean(row?.reviewCandidateId && row.reviewCandidateId === task.candidateId), summary } : null,
    acceptance: row?.artifactId && row.latestVersion ? { artifactId: row.artifactId, version: row.latestVersion, runId: row.reportRunId,
      candidateId: row.reportCandidateId, counts: row.counts, media: row.media } : null,
    pullRequest: row?.pullRequest ?? null };
}

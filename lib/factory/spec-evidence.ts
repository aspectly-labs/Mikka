import { createHash } from 'node:crypto';
import { planSpec, planSplit } from '@mikka/protocol/plan';
import { runReport } from '@mikka/protocol/run';
import { sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { agentRuns, agents, attentionSettings, factoryAttempts, factoryEvents, factoryTasks, issues, threads } from '../db/schema';
import { jsonbPath, jsonbText } from '../primitives/jsonb-predicates';
import { pgStatement } from '../tenant-data/pg-statement';
import { maskFactoryNote } from './note-mask';
import { factoryRunBotMatches } from './run-scope';
import { FactoryError } from './contract';
import { factoryEventId } from './event-id';
import type { FactoryTask, FactoryTaskRecord } from './store';

// Some submissions contain only a report summary or a spec without a split.
// A malformed section or split must never turn into a summary-only approval.
const submission = z.object({
  summary: runReport.shape.summary.nullable(),
  plan: z.object({ spec: planSpec.nullable(), split: planSplit.optional() }).nullable(),
});

interface SpecRow {
  id: string; botId: string | null; summary: unknown; plan: unknown;
  continuesRunId: string | null; threadId: string | null;
  issueTitle: string; author: string; locale: string;
}

/** Use the authorized task's exact submission. Approval holds the evidence
 * through dispatch, while a browser read stays in its read-only snapshot. */
export async function readFactorySpecEvidence(tx: PoolClient, task: FactoryTaskRecord, use: 'preview' | 'approval' | 'artifact') {
  const lock = use === 'approval' ? sql`FOR UPDATE OF attempt,r` : use === 'artifact' ? sql`FOR UPDATE OF attempt` : sql``;
  const { rows: [row] } = await tx.query<SpecRow>(...pgStatement(sql`
    SELECT r.id,r."botId",r."continuesRunId",r.thread_id AS "threadId",
      ${jsonbPath(sql`r.report`, 'summary')} AS summary,${jsonbPath(sql`r.report`, 'plan')} AS plan,
      left(i.title,500) AS "issueTitle",left(agent.name,200) AS author,COALESCE(settings.locale,'zh-CN') AS locale
    FROM ${factoryAttempts} attempt JOIN ${factoryTasks} task ON task.id=attempt."taskId" AND task."attemptId"=attempt.id
    JOIN ${agentRuns} r ON r.id=attempt."runId" AND r."userId"=task."userId" AND r."issueId"=task."issueId"
    JOIN ${agents} agent ON agent.id=r."agentId" AND agent."userId"=task."userId"
    JOIN ${issues} i ON i.id=task."issueId" AND i."workspaceId"=task."workspaceId" AND i."ownershipState"='bound'
    LEFT JOIN ${attentionSettings} settings ON settings."userId"=task."userId"
    WHERE attempt.id=${task.attemptId} AND task.id=${task.id} AND task."userId"=${task.userId} AND task."issueId"=${task.issueId}
      AND task."workspaceId"=${task.workspaceId ?? null} AND r."workspaceId"=task."workspaceId"
      AND (task."threadId" IS NULL OR r.thread_id=task."threadId")
      AND task."sourceEventId"=${task.sourceEventId} AND ${jsonbText(sql`attempt.output`, 'requestEpoch')}=task."sourceEventId"::text
      AND attempt.stage='spec' AND attempt.status='passed' AND r.kind='plan' AND r.status='succeeded'
      AND r."stopReason"='submitted' AND r."stopRequestedAt" IS NULL AND r."deletedAt" IS NULL
      AND btrim(r."sessionId")<>'' AND attempt."sessionId"=r."sessionId"
    ${lock}`));
  if (!row || !await factoryRunBotMatches(tx, task, row)) return null;
  const parsed = submission.safeParse(row);
  if (!parsed.success) return null;
  const spec = parsed.data.plan?.spec ?? null;
  const split = parsed.data.plan?.split;
  const summary = parsed.data.summary?.trim() || null;
  if (!spec && (!summary || split)) return null;
  const [{ withDatabaseClient }, { secretMaskerFor }] = await Promise.all([import('../db'), import('../secrets/runtime')]);
  const mask = await withDatabaseClient(tx, () => secretMaskerFor({ workspaceId: task.workspaceId, ownerId: task.userId }));
  const text = (value: string) => maskFactoryNote(value, mask);
  const visibleSummary = spec ? spec.summary : summary;
  const plan = {
    runId: row.id,
    title: spec ? text(spec.title) : null,
    summary: visibleSummary ? text(visibleSummary) : null,
    sections: spec?.sections.map(section => ({ heading: text(section.heading), items: section.items.map(text) })) ?? [],
    criteria: split?.issues.map(issue => ({ heading: text(issue.title), items: issue.criteria.map(item => text(item.body)) })) ?? [],
  };
  const comparison = use === 'preview' && row.continuesRunId && row.threadId
    ? await previousRevision(tx, task, row.continuesRunId, row.threadId, text) : null;
  return { plan: { ...plan, digest: digestFor(plan) }, comparison, issueTitle: text(row.issueTitle), author: text(row.author), locale: row.locale };
}

/** Only the browser and desktop approval surface receives the submitted text. */
export async function publicFactorySpecification(tx: PoolClient, task: FactoryTaskRecord) {
  const evidence = await readFactorySpecEvidence(tx, task, 'preview');
  if (!evidence) return null;
  const { plan, comparison } = evidence;
  return comparison
    ? { threadId: comparison.threadId, specification: { ...plan, previousRevision: comparison.previousRevision } }
    : { specification: plan };
}

// The text visible to a person is also the content the Workers receive. In
// particular, split commands and other planner-only metadata grant no authority.
const group = z.object({ heading: z.string(), items: z.array(z.string()) });
const specification = z.object({
  runId: z.uuid(), title: z.string().nullable(), summary: z.string().nullable(),
  sections: z.array(group), criteria: z.array(group),
});
const approvedSubmission = specification.extend({ digest: z.string().regex(/^[0-9a-f]{64}$/) });
type Specification = z.infer<typeof specification>;
type Criteria = Pick<Specification, 'runId' | 'criteria'>;

// Bind the saved draft to the actual predecessor, including for issue-backed
// tasks without their own threadId. Never give the old draft decision fields.
const revisionSnapshot = z.object({ feedback: z.string().min(1), plan: specification });
async function previousRevision(tx: PoolClient, task: FactoryTaskRecord, runId: string, threadId: string,
  text: (value: string) => string) {
  const { rows: [row] } = await tx.query<{ id: string; botId: string | null; request: unknown }>(...pgStatement(sql`
    SELECT r.id,r."botId",e.request FROM ${factoryEvents} e
    JOIN ${factoryAttempts} a ON a."taskId"=e."taskId" AND a."runId"=${runId} AND a.stage='spec' AND a.status='passed'
    JOIN ${agentRuns} r ON r.id=a."runId" AND r."sessionId"=a."sessionId" AND r.kind='plan'
      AND r."userId"=${task.userId} AND r."workspaceId"=${task.workspaceId ?? null} AND r."issueId"=${task.issueId}
      AND r.thread_id=${threadId} AND r."deletedAt" IS NULL
    JOIN ${threads} th ON th.id=r.thread_id AND th.owner_id=r."userId" AND th.workspace_id=r."workspaceId"
      AND th.issue_id=r."issueId" AND th.bot_id IS NOT DISTINCT FROM ${task.botId}::uuid
      AND th.kind='work' AND th.archived_at IS NULL
    WHERE e."taskId"=${task.id} AND ${jsonbText(sql`e.request`, 'kind')}='spec_revision'
      AND ${jsonbText(sql`e.request`, 'attemptId')}=${task.attemptId}
      AND ${jsonbText(sql`e.request`, 'sourceEventId')}=${task.sourceEventId}
      AND ${jsonbText(sql`a.output`, 'requestEpoch')}=${task.sourceEventId}`));
  if (!row || !await factoryRunBotMatches(tx, task, row)) return null;
  const snapshot = revisionSnapshot.safeParse(row.request);
  if (!snapshot.success || snapshot.data.plan.runId !== runId) return null;
  const { feedback, plan: { title, summary, sections, criteria } } = snapshot.data;
  const groups = (values: Specification['sections']) => values.map(({ heading, items }) =>
    ({ heading: text(heading), items: items.map(text) }));
  return { threadId, previousRevision: { feedback: text(feedback), plan: {
    title: title && text(title), summary: summary && text(summary), sections: groups(sections), criteria: groups(criteria),
  } } };
}

function workerCriteria(plan: Criteria) {
  return plan.criteria.map(({ heading, items }, section) => ({
    heading, items: items.map((text, item) => ({
      criterionId: factoryEventId('plan-criterion', `${plan.runId}:${section}:${item}`), text,
    })),
  }));
}

export function approvedPlanCriteria(plan: Criteria) {
  return workerCriteria(plan).flatMap(group => group.items);
}

export function approvedWorkerPlan({ runId, title, summary, sections, criteria }: Specification) {
  return { runId, title, summary, sections, criteria: workerCriteria({ runId, criteria }) };
}

function digestFor(plan: Specification) {
  // These are the actual limits of the result and native content protocols.
  if (plan.criteria.reduce((sum, group) => sum + group.items.length, 0) > 200 ||
      JSON.stringify(approvedWorkerPlan(plan)).length > 499_900) return null;
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

type TaskScope = Pick<FactoryTask, 'id' | 'userId' | 'sourceEventId' | 'revision' | 'issueId' | 'workspaceId'>;

/** Read the exact snapshot authorized for this request, even after its run
 * leaves the activity window. Never substitute a newer planner report. */
export async function readApprovedSpecification(tx: Pick<PoolClient, 'query'>, task: TaskScope) {
  const { rows: [row] } = await tx.query<{
    eventId: string; attemptId: string; revision: number; createdAt: Date; specification: unknown;
    runId: string | null; finishedAt: Date | null;
  }>(...pgStatement(sql`
    SELECT s."eventId",s."attemptId",s.revision,s."createdAt",s.specification,r.id AS "runId",r."finishedAt"
    FROM factory_spec_approvals s
    JOIN ${factoryTasks} t ON t.id=s."taskId" AND t."userId"=s."userId" AND t."sourceEventId"=s."sourceEventId"
    LEFT JOIN ${factoryAttempts} a ON a.id=s."attemptId" AND a."taskId"=s."taskId" AND a.stage='spec'
      AND a.status='passed' AND ${jsonbText(sql`a.output`, 'requestEpoch')}=s."sourceEventId"::text
    LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=s."userId" AND r."issueId"=t."issueId"
      AND r."workspaceId"=t."workspaceId" AND r."sessionId"=a."sessionId" AND r.kind='plan'
    WHERE s."taskId"=${task.id} AND s."userId"=${task.userId} AND s."sourceEventId"=${task.sourceEventId}
      AND s.revision<${task.revision} AND t."issueId"=${task.issueId} AND t."workspaceId"=${task.workspaceId ?? null}
    ORDER BY s.revision DESC LIMIT 1`));
  if (!row) return null;
  const parsed = approvedSubmission.safeParse(row.specification);
  if (!parsed.success || parsed.data.runId !== row.runId) throw new FactoryError('factoryEvidenceRequired');
  const { digest, ...plan } = parsed.data;
  if (digestFor(plan) !== digest) throw new FactoryError('factoryEvidenceRequired');
  return { ...parsed.data, approvalEventId: row.eventId, attemptId: row.attemptId, approvedRevision: row.revision,
    approvedAt: row.createdAt, finishedAt: row.finishedAt };
}

import { taskDelivery } from '../tenant-data/factory-publication'
import { taskReviews } from '../tenant-data/factory-attempts'
import type { PoolClient } from "pg";
import { factoryDecisionWarnings, type ProjectDecisionWarning } from "../project-decision-warnings";
import { VERIFY_STATUSES, criterionVerificationStatus, runCriterion, type CriterionStatus, type VerifyStatus } from "@mikka/protocol/run";
import { redactFactoryCheckText } from "./checks";
import { FACTORY_STATUSES, type FactoryStatus } from "./contract";
import { citedQuestionCommandSources, type QuestionCommandOrigin } from "./question-command-sources";

/** B8/B9 (Figma 357:4750): one row per review attempt. Read-only. */
interface FactoryCheckCriterion {
  criterionId: string | null;
  text: string | null;
  passed: boolean;
  status: CriterionStatus;
  reason: string | null;
  evidence: string | null;
  command: string | null;
  exitCode: number | null;
}
interface FactoryCheckResult {
  attemptId: string;
  stage: "review";
  /** Closed union, same values as the factory_attempts CHECK constraint. Rows with any other value are dropped. */
  status: FactoryStatus;
  /** The candidate this check ran against (factory_attempts.candidateId); null = not bound to a candidate. */
  candidateId: string | null;
  /** That candidate's commit sha; null when candidateId is null. */
  candidateSha: string | null;
  runId: string | null;
  criteria: FactoryCheckCriterion[];
  commandSources?: QuestionCommandOrigin[];
  /** null when the run has no report, or report.verify.status is not one of VERIFY_STATUSES. command is null when the report has none. */
  verify: { status: VerifyStatus; command: string | null; exitCode: number | null } | null;
}
/** B11 header (the rest of #445's list fields, on the detail). */
interface FactoryDelivery {
  candidateSha: string | null;
  previewDatabaseBranch: string | null;
  machineName: string | null;
  pullRequest: { url: string; title?: string; state: "open" | "draft" | "merged" | "closed" } | null;
  /** factory_candidates.repository of the current candidate (e.g. "owner/repo"). */
  repository: string | null;
  /** factory_candidates.environment: where the candidate was built (e.g. "device:<id>"), not a deploy target. */
  environment: string | null;
  /** The PR's head and base branch, as the publication recorded them; null before there is one. */
  branch: { head: string; base: string | null } | null;
  /** The owner's connected GitHub login: the account 批准并合并 merges as. null when none is connected. */
  mergeAs: string | null;
  /** The candidate run's own one-paragraph summary of its change, redacted and bounded. */
  summary: string | null;
}
export interface FactoryTaskDetail { checks: FactoryCheckResult[]; delivery: FactoryDelivery; decisionWarnings: ProjectDecisionWarning[] }
type Task = { id: string; issueId: string; candidateId: string | null; userId: string };

const text = (v: unknown) => (typeof v === "string" && v.trim() ? redactFactoryCheckText(v) : null);

export function factoryCriteria(report: unknown): FactoryCheckCriterion[] {
  const fallback = verifyOf(report);
  const list = (report as { criteria?: unknown } | null)?.criteria;
  if (!Array.isArray(list)) return [];
  // Filter first, then cap, so malformed entries never take one of the 200 slots.
  return list.flatMap((c) =>
    c && typeof c === "object" && typeof (c as { passed?: unknown }).passed === "boolean"
      ? [{
          criterionId: typeof (c as { criterionId?: unknown }).criterionId === "string" ? (c as { criterionId: string }).criterionId : null,
          text: text((c as { text?: unknown }).text),
          passed: (c as { passed: boolean }).passed,
          status: runCriterion.safeParse(c).success ? criterionVerificationStatus(runCriterion.parse(c)) : "unverified",
          reason: text((c as { reason?: unknown }).reason),
          evidence: text((c as { evidence?: unknown }).evidence),
          command: text((c as { command?: unknown }).command) ?? fallback?.command ?? null,
          exitCode: text((c as { command?: unknown }).command) ? (Number.isSafeInteger((c as { exitCode?: unknown }).exitCode) ? (c as { exitCode: number }).exitCode : null) : fallback?.exitCode ?? null,
        }]
      : [],
  ).slice(0, 200);
}
function verifyOf(report: unknown): FactoryCheckResult["verify"] {
  const v = (report as { verify?: Record<string, unknown> } | null)?.verify;
  if (!v || !(VERIFY_STATUSES as readonly unknown[]).includes(v.status)) return null;
  return {
    status: v.status as VerifyStatus,
    command: text(v.command),
    exitCode: typeof v.exitCode === "number" ? v.exitCode : null,
  };
}

/** SELECTs only: no INSERT/UPDATE, no event, no lock beyond what the caller holds. */
export async function factoryTaskDetail(
  tx: PoolClient,
  task: Task,
): Promise<FactoryTaskDetail> {
  const { rows } = await tx.query<{ id: string; stage: FactoryCheckResult["stage"]; status: string; candidateId: string | null; candidateSha: string | null; runId: string | null; report: unknown; check: unknown }>(
    ...taskReviews(task),
  );
  const checks: FactoryCheckResult[] = [];
  for (const row of rows) {
    if (!(FACTORY_STATUSES as readonly string[]).includes(row.status)) continue;
    const criteria = factoryCriteria(row.report);
    const commandSources = citedQuestionCommandSources(row.check, criteria, row.candidateId, row.candidateSha);
    checks.push({
      attemptId: row.id,
      stage: row.stage,
      status: row.status as FactoryStatus,
      candidateId: row.candidateId,
      candidateSha: row.candidateId ? row.candidateSha : null,
      runId: row.runId,
      criteria,
      ...(commandSources.length ? { commandSources } : {}),
      verify: verifyOf(row.report),
    });
  }
  const { rows: [d] } = await tx.query<{ sha: string | null; repository: string | null; environment: string | null; previewDatabaseBranch: string | null; machineName: string | null; pullRequest: FactoryDelivery["pullRequest"]; head: string | null; base: string | null; mergeAs: string | null; summary: string | null }>(
    ...taskDelivery(task),
  );
  return {
    checks,
    decisionWarnings: await factoryDecisionWarnings(tx, task),
    delivery: {
      candidateSha: d?.sha ?? null,
      previewDatabaseBranch: text(d?.previewDatabaseBranch),
      machineName: text(d?.machineName),
      repository: d?.repository ?? null,
      environment: d?.environment ?? null,
      pullRequest: d?.pullRequest ?? null,
      branch: d?.head ? { head: d.head, base: d.base ?? null } : null,
      mergeAs: d?.mergeAs ?? null,
      summary: text(d?.summary),
    },
  };
}

import type { RunAssignment, StopReason } from "@mikka/protocol"
import { planHandoff, planSplitProblem } from "@mikka/protocol/plan"
import { runCriterion, runReport, type RunCriterion } from "@mikka/protocol/run"
import type { AgentReport } from "../adapters/types"
import type { Logger } from "../log"

type Assignment = Pick<RunAssignment, "kind" | "factoryCheck" | "harness">

export function allowsRepositorySelection(assignment: Assignment) {
  return !assignment.factoryCheck && (assignment.kind === "implement" || assignment.kind === "fix")
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function reportText(value: unknown, limit = 2_000) {
  return typeof value === "string" ? value.trim().slice(0, limit) || undefined : undefined
}

/** Invalid entries do not consume any of the report's 200 verdicts. */
function criteriaFromHandoff(entries: unknown[]) {
  const criteria: RunCriterion[] = []
  for (const entry of entries) {
    if (criteria.length >= 200) break
    const raw = fields(entry)
    const criterionId = runCriterion.shape.criterionId.safeParse(raw.criterionId).data
    const text = reportText(raw.text)
    if (!criterionId && !text) continue
    const reason = reportText(raw.reason)
    const resolution = reportText(raw.resolution)
    const command = reportText(raw.command)
    const { passed, status, exitCode, evidence } = raw
    const criterion = runCriterion.safeParse({
      ...(criterionId ? { criterionId } : {}),
      ...(text ? { text } : {}),
      passed,
      ...(status !== undefined ? { status } : {}),
      ...(reason ? { reason } : {}),
      ...(resolution ? { resolution } : {}),
      ...(command ? { command } : {}),
      ...(command && (exitCode === null || Number.isSafeInteger(exitCode)) ? { exitCode } : {}),
      ...(typeof evidence === "string" ? { evidence: evidence.slice(0, 10_000) } : {}),
    })
    if (criterion.success) criteria.push(criterion.data)
  }
  return criteria
}

/**
 * Only agent-authored fields may cross from a file or adapter into a report.
 * Keep useful siblings when a field is invalid. The host owns the assignment
 * and stop reason, even if the handoff claims a different kind of work.
 */
export function decodeAgentReport(
  input: unknown, assignment: Assignment, stopReason: StopReason, log?: Logger,
): AgentReport {
  const raw = fields(input)
  const report: AgentReport = {}
  const { shape } = runReport
  const awaitingCi = shape.awaitingCi.safeParse(raw.awaitingCi).data
  if (awaitingCi) report.awaitingCi = awaitingCi
  const question = shape.question.safeParse(raw.question).data
  if (question) report.question = question
  const visualEvidence = shape.visualEvidence.safeParse(raw.visualEvidence).data
  if (visualEvidence) report.visualEvidence = visualEvidence
  const reviewVerdict = shape.reviewVerdict.safeParse(raw.reviewVerdict).data
  if (reviewVerdict) report.reviewVerdict = reviewVerdict
  if (typeof raw.summary === "string") report.summary = raw.summary.slice(0, 10_000)
  if (Array.isArray(raw.openQuestions) && raw.openQuestions.every(q => typeof q === "string"))
    report.openQuestions = raw.openQuestions.slice(0, 50).map(q => q.slice(0, 2_000))
  if (typeof raw.nextStep === "string") report.nextStep = raw.nextStep.slice(0, 2_000)
  else if (raw.nextStep === null) report.nextStep = null
  if (typeof raw.blockedOn === "string") report.blockedOn = raw.blockedOn.slice(0, 500)
  const preview = reportText(raw.previewDatabaseBranch, 500)
  if (preview) report.previewDatabaseBranch = preview
  const verification = fields(raw.verificationCommand)
  const command = reportText(verification.command)
  const basis = reportText(verification.basis)
  if (command && basis) report.verificationCommand = { command, basis }
  if (Array.isArray(raw.criteria)) report.criteria = criteriaFromHandoff(raw.criteria)

  // A cancelled mock replay retains its observation. Only a blocked stop
  // makes finishRun retain the checkout for continuation.
  if (allowsRepositorySelection(assignment) &&
    (stopReason === "blocked" || (assignment.harness === "mock" && stopReason === "cancelled"))) {
    const selection = shape.repositorySelection.safeParse(raw.repositorySelection).data
    if (selection) report.repositorySelection = selection
  }
  if (assignment.kind === "plan" && raw.plan) {
    const plan = planHandoff.safeParse(raw.plan).data
    if (!plan) log?.warn("planning hand-in did not match the spec and split shapes")
    else if (planSplitProblem(plan.split)) log?.warn("planning hand-in proposes a split that cannot be built")
    else report.plan = plan
  }
  return report
}

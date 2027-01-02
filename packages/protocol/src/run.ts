// Run completion (ADR 0012, ADR 0016). The daemon only executes runs and
// reports how each one ended; it never writes issue state.
// `POST /v1/runs/:runId/complete` is the only path that moves an issue to
// in_review, and only for `submitted` with the daemon's verify not failed.
//
// This file is the single owner of the stop reasons and the handoff report:
// the daemon builds `RunReport`s with it, the server validates them with it,
// and `agent_run.report` stores exactly this shape.
import { z } from "zod"
import { profileSkillRunReportSchema } from "./skill"
import { providerFailureSchema } from "./provider-failure"
import { runFailureSchema } from "./run-failure"
import { isClaudeGoalControl } from "./slash-commands"

/**
 * What an agent run is for (ADR 0012, ADR ORV-205). Must match `RUN_KINDS` in
 * packages/db, which owns the column.
 */
export const RUN_KINDS = ["implement", "acceptance", "fix", "plan"] as const
export type RunKind = (typeof RUN_KINDS)[number]

export type ThreadGoalDefinition = {
  harness?: string
  followUpControl?: { kind: string; name?: string }
  codexGoal?: unknown
}

export function hasNativeThreadGoal(definition: ThreadGoalDefinition | null | undefined) {
  return Boolean(definition?.codexGoal || isClaudeGoalControl(definition?.harness, definition?.followUpControl))
}

export const goalObjectiveSchema = z.string().trim().min(1).max(10_000)

export const codexGoalSchema = z.strictObject({
  id: z.uuid(),
  objective: goalObjectiveSchema,
  tokenBudget: z.number().int().min(1).nullable(),
})
export type CodexGoal = z.infer<typeof codexGoalSchema>
export const codexGoalRequestSchema = codexGoalSchema.pick({ tokenBudget: true })
export const codexGoalIntentSchema = codexGoalSchema.extend({ resume: z.literal(true).optional() })
export type CodexGoalIntent = z.infer<typeof codexGoalIntentSchema>

export const botGoalControlSchema = z.strictObject({
  kind: z.enum(['pause', 'resume', 'clear']),
  goalId: z.uuid(),
  operationId: z.uuid(),
  generation: z.number().int().positive(),
})
export const botGoalReadSchema = z.strictObject({
  goal: z.strictObject({
    id: z.uuid(),
    objective: goalObjectiveSchema,
    generation: z.number().int().positive(),
    status: z.enum(['starting', 'active', 'pausing', 'paused', 'blocked', 'complete']),
  }).nullable(),
  sessionId: z.string().min(1).nullable(),
  retryControl: botGoalControlSchema.extend({ kind: z.enum(['pause', 'resume']) }).optional(),
})
export type BotGoalRead = z.infer<typeof botGoalReadSchema>

const codexGoalUsage = z.strictObject({
  tokensUsed: z.number().int().nonnegative(),
  timeUsedSeconds: z.number().int().nonnegative(),
})
export const codexGoalExecutionSchema = codexGoalSchema.extend({ priorUsage: codexGoalUsage.optional() })
export type CodexGoalExecution = z.infer<typeof codexGoalExecutionSchema>

/** A retry cannot inherit the authority to activate a Goal from another run. */
export const codexGoalBindingSchema = codexGoalExecutionSchema.extend({ runId: z.string().min(1).max(64) })
export type CodexGoalBinding = z.infer<typeof codexGoalBindingSchema>
export const codexGoalProgressSchema = codexGoalUsage.extend({
  goalId: z.uuid(),
  sessionId: z.string().min(1).max(500),
  status: z.enum(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']),
})
export type CodexGoalProgress = z.infer<typeof codexGoalProgressSchema>

/** What an agent's question is about. There is no `permission` kind: agents
 * never ask a human for permission (ADR 2026-11-27-1615). */
export const RUN_QUESTION_KINDS = [
  "context",
  "decision",
  "external",
] as const
export const runQuestion = z
  .object({
    questionId: z.uuid(),
    purpose: z.literal("verification_command").optional(),
    kind: z.enum(RUN_QUESTION_KINDS).default("decision"),
    question: z.string().trim().min(1).max(4000),
    context: z.string().trim().max(4000).optional(),
    options: z.array(z.string().trim().min(1).max(4000)).max(20).default([]),
  })
  .strict()
export type RunQuestion = z.infer<typeof runQuestion>

import { planHandoff } from "./plan"

/** Why a run stopped. Must match `agent_run.stop_reason` in packages/db. */
export const RUN_STOP_REASONS = [
  "submitted",
  "goal_finished",
  "goal_stopped",
  "plan_finished",
  "turn_ended",
  "asked_human",
  "blocked",
  "cancelled",
  "error",
  "timeout",
  "device_lost",
  /** The subscription's quota or rate limit ran out mid-run (see `resetsAt`). */
  "quota_exhausted",
  /** The model provider refused the request or remained unavailable after its short retries. */
  "provider_failure",
] as const
export const runStopReason = z.enum(RUN_STOP_REASONS)
export type RunStopReason = z.infer<typeof runStopReason>

const shortList = z.array(z.string().max(1_000)).max(5_000)

export const VERIFY_STATUSES = ["passed", "failed", "not_run"] as const
export const verifyStatus = z.enum(VERIFY_STATUSES)
export type VerifyStatus = z.infer<typeof verifyStatus>

/**
 * The daemon's commit and push of a verified hand-in (ADR 0024). The
 * orchestrator opens or updates the issue's pull request from `branch` and
 * waits for CI on `commit`.
 */
export const runPublish = z.object({
  /** Where the commit went: the issue's branch, or the run's own. */
  branch: z.string().max(500),
  /** Null when nothing was committed (no changes, or the commit failed). */
  commit: z.string().max(100).nullable(),
  pushed: z.boolean(),
  remote: z.string().max(200).nullable(),
  /**
   * Why nothing was pushed when that was expected: the agent changed
   * nothing, or the repo has not approved pushes. Absent with
   * `pushed: false` means the commit or the push failed (see `note`).
   */
  skipped: z.enum(["no_changes", "not_approved"]).optional(),
  note: z.string().max(2_000).optional(),
})
export type RunPublish = z.infer<typeof runPublish>

/** Frozen server assignment context for the concrete report benchmark. */
export const runBenchmarkContext = z.object({
  sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
  benchmarkDigest: z.string().regex(/^[a-f0-9]{64}$/),
  caseId: z.string().min(1).max(200),
  fixtureDigest: z.string().regex(/^[a-f0-9]{64}$/),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

/** Requested configuration and separately observed adapter protocol model. */
export const runExecution = runBenchmarkContext.extend({
  harness: z.enum(["codex", "claude_code", "cursor"]),
  requestedModel: z.string().min(1).max(500).nullable(),
  observedModel: z.string().min(1).max(500).nullable(),
  verifyCommand: z.string().min(1).max(2_000),
}).strict()
export type RunExecution = z.infer<typeof runExecution>

/** Host-observed runtime used to freeze the first baseline's execution settings. */
export const runRuntime = runExecution.pick({ harness: true, requestedModel: true, observedModel: true,
  policyDigest: true, sourceCommit: true }).strict()
export type RunRuntime = z.infer<typeof runRuntime>

/** Agent-selected target; the host reauthorizes it before creating another execution. */
export const runRepositorySelection = z.object({
  repository: z.string().trim().min(1).max(4_000),
  reason: z.string().trim().min(1).max(2_000),
  observedRemote: z.string().max(4_000).nullable(),
  observedHead: z.string().regex(/^[a-f0-9]{40}$/),
}).strict()

/** Host reread of the mounted bytes after the actual adapter session opens. */
export const runSkillMount = z.object({
  receiptId: z.uuid(),
  versionId: z.uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sessionId: z.string().min(1).max(500),
  mountedAt: z.iso.datetime(),
}).strict()
export type RunSkillMount = z.infer<typeof runSkillMount>

/**
 * What one run's prompt carried of its skills. The daemon derives it from the
 * same plan it built the skills section with, so the app can say which skills
 * the agent was given in full and which it had to open a file to read.
 */
export const runSkillPrompt = z.object({
  /** The character budget the bodies were measured against. */
  budgetChars: z.number().int().nonnegative(),
  /** Characters of bodies the inlined skills carried. */
  usedChars: z.number().int().nonnegative(),
  /** Skills whose whole body the prompt carried. */
  inlined: z.array(z.string().min(1).max(80)).max(20),
  /** Skills the prompt named by description only, in the order given. */
  deferred: z.array(z.string().min(1).max(80)).max(20),
}).strict()
export type RunSkillPrompt = z.infer<typeof runSkillPrompt>

export const CRITERION_STATUSES = ["passed", "failed", "unverified"] as const
export const criterionStatus = z.enum(CRITERION_STATUSES)
export type CriterionStatus = z.infer<typeof criterionStatus>
export const REVIEW_VERDICTS = ["passed", "changes_requested", "needs_judgment"] as const
export const reviewVerdict = z.enum(REVIEW_VERDICTS)
export type ReviewVerdict = z.infer<typeof reviewVerdict>

/** An unavailable observation stays distinct from an observed mismatch. */
export const runCriterion = z.object({
  criterionId: z.uuid().optional(),
  text: z.string().max(2_000).optional(),
  /** Kept for older consumers; unverified is always false, never an invented pass. */
  passed: z.boolean(),
  status: criterionStatus.optional(),
  reason: z.string().trim().min(1).max(2_000).optional(),
  resolution: z.string().trim().min(1).max(2_000).optional(),
  evidence: z.string().max(10_000).optional(),
  command: z.string().trim().min(1).max(2_000).optional(),
  exitCode: z.number().int().nullable().optional(),
}).superRefine((value, ctx) => {
  if (value.status && value.passed !== (value.status === "passed"))
    ctx.addIssue({ code: "custom", path: ["passed"], message: "Criterion status and passed disagree" })
  if (value.status === "unverified" && !value.reason)
    ctx.addIssue({ code: "custom", path: ["reason"], message: "An unverified criterion needs its reason" })
})
export type RunCriterion = z.infer<typeof runCriterion>
export const criterionVerificationStatus = (criterion: RunCriterion): CriterionStatus =>
  criterion.status ?? (criterion.passed ? "passed" : "failed")

/** Host-observed session exit or clean idle turn end and the final authenticated workspace upload. */
const settledSafePointBase = {
  observedAt: z.iso.datetime({ offset: true }),
  checkpoint: z.enum(['ready', 'unavailable']),
  checkpointTakenAt: z.iso.datetime({ offset: true }).optional(),
}
const hasValidSafePointCheckpoint = (value: { observedAt: string; checkpoint: 'ready' | 'unavailable'; checkpointTakenAt?: string }) =>
  value.checkpoint === 'ready'
    ? value.checkpointTakenAt !== undefined && Date.parse(value.observedAt) >= Date.parse(value.checkpointTakenAt)
    : value.checkpointTakenAt === undefined
const exitedSafePoint = z.object({ ...settledSafePointBase, session: z.literal('exited') }).strict()
  .refine(hasValidSafePointCheckpoint, { message: 'A ready final checkpoint requires its acknowledged snapshot time' })
const idleSafePoint = z.object({ ...settledSafePointBase, session: z.literal('idle') }).strict()
  .refine(hasValidSafePointCheckpoint, { message: 'A ready final checkpoint requires its acknowledged snapshot time' })

/** #4072, ADR 2026-12-06-1325. A drained preparation can release the
 * original machine. It proves neither a process exit nor a portable upload. */
export const runSafePoint = z.discriminatedUnion('session', [exitedSafePoint, idleSafePoint, z.strictObject({
  observedAt: z.iso.datetime({ offset: true }),
  session: z.literal('not_started'),
  workspace: z.enum(['absent', 'ready']),
  checkpoint: z.literal('unavailable'),
  checkpointTakenAt: z.never().optional(),
})])

/**
 * The handoff report sent with every run completion. The agent fills what
 * it can through its submit / ask / blocker call (summary, open questions,
 * next step, blocker and the optional fields below); the daemon always adds
 * the files changed in the worktree and its own verify result, so an agent
 * cannot report its own verify as passed.
 */
export const runVisualEvidence = z.array(z.object({ captureId: z.uuid(), publicSafe: z.literal(true) }).strict()).max(40)

export const RUN_REPOSITORY_FILE_STATUSES = ['modified', 'added', 'deleted', 'untracked', 'renamed'] as const
export const runRepositoryFileStatus = z.enum(RUN_REPOSITORY_FILE_STATUSES)
export type RunRepositoryFileStatus = z.infer<typeof runRepositoryFileStatus>

export const runRepositoryFileChange = z.strictObject({
  repositoryKey: z.string().min(1).max(1000),
  path: z.string().min(1).max(1000),
  status: runRepositoryFileStatus,
})
export type RunRepositoryFileChange = z.infer<typeof runRepositoryFileChange>

export const runRepositoryChanges = z.strictObject({
  files: z.array(runRepositoryFileChange).max(5_000),
  unavailable: z.array(z.string().min(1).max(1000)).max(100).optional(),
})
export type RunRepositoryChanges = z.infer<typeof runRepositoryChanges>

export const runReport = z.object({
  /** Receipt of the live PR subscription for work handed in while awaiting CI. */
  awaitingCi: z.uuid().optional(),
  repositorySelection: runRepositorySelection.optional(),
  /** Worktree base journaled before the adapter started; never agent-supplied. */
  sourceCommit: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  /** Daemon-created local snapshot of a non-repository delivery; never a published code candidate. */
  deliverableCommit: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  skillMount: runSkillMount.optional(),
  /**
   * Which of the run's skills its prompt carried in full, and which it listed
   * by description only because their bodies did not fit the prompt budget.
   * The daemon sets this from the same plan it built the prompt with; the app
   * shows the deferred ones, so a body the agent had to go read is visible
   * rather than silently missing.
   *
   * Distinct from `profileSkills` below: that reports Profile Skills the agent
   * loads on demand through `load_skill`, this reports the workspace skills
   * this prompt inlined or deferred.
   */
  skillPrompt: runSkillPrompt.optional(),
  /** Profile Skills the run selected and the ones its agent actually loaded
   * through `load_skill`. Daemon-authored; assigned is never loaded. */
  profileSkills: profileSkillRunReportSchema.optional(),
  execution: runExecution.optional(),
  runtime: runRuntime.optional(),
  /** What was done, in a few sentences. Empty when the run crashed early. */
  summary: z.string().max(10_000),
  /** Paths relative to the worktree root (from `git status`). */
  filesChanged: shortList,
  /** Daemon-owned per-repository file statuses and partial read failures for thread-scoped worktrees. */
  repositoryChanges: runRepositoryChanges.optional(),
  /** The daemon's run of the issue's verify command after a submit. */
  verify: z.object({
    status: verifyStatus,
    command: z.string().max(2_000).optional(),
    /** Actual process outcome from the daemon, never the agent. */
    exitCode: z.number().int().nullable().optional(),
    signal: z.string().max(100).nullable().optional(),
    timedOut: z.boolean().optional(),
    /** Tail of the command output. */
    output: z.string().max(10_000).optional(),
  }),
  openQuestions: z.array(z.string().max(2_000)).max(50),
  /** What should happen next, from the agent's point of view. */
  question: runQuestion.optional(),
  nextStep: z.string().max(2_000).nullable(),
  /** For `blocked`: the external condition, e.g. `quota_exhausted`. */
  blockedOn: z.string().max(500).optional(),
  /**
   * For `quota_exhausted`: when the subscription's quota resets, as the CLI
   * reported it; null when it gave no time. Set by the daemon only.
   */
  resetsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  /** Classified by the adapter from a terminal provider error; never agent-supplied. */
  providerFailure: providerFailureSchema.optional(),
  /** Final upload for provider_failure or native quota_exhausted; unavailable requires the original worktree. */
  providerCheckpoint: z.enum(["ready", "unavailable"]).optional(),
  /** Daemon-owned terminal evidence; unavailable never authorizes discarding the original workspace. */
  safePoint: runSafePoint.optional(),
  /** Daemon-owned receipt for an exact, unchanged read-only candidate. */
  check: z.object({
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    readOnly: z.literal(true),
  }).optional(),
  /** Preview branch created or used by the producing run; descriptive metadata only. */
  previewDatabaseBranch: z.string().trim().min(1).max(500).optional(),
  /** Acceptance criteria the agent checked, with evidence. */
  criteria: z.array(runCriterion).max(200).optional(),
  /** Captures from this run whose full visible content was checked for public sharing.
   * This is an explicit content review, not an automatic pixel-redaction claim.
   * The server resolves capture ownership and creates the existing share URL. */
  visualEvidence: runVisualEvidence.optional(),
  /** A review completes once; this verdict never changes daemon-owned verification. */
  reviewVerdict: reviewVerdict.optional(),
  /**
   * A `plan` run's hand-in: the spec it wrote and the split it proposes for
   * it (ADR ORV-205). Only the daemon sets this, and only for a `plan` run.
   */
  plan: planHandoff.optional(),
  interfacesProduced: shortList.optional(),
  knownIssues: shortList.optional(),
  notesForNext: z.string().max(10_000).optional(),
  /** Set by the daemon after a verified submit; never by the agent. */
  publish: runPublish.optional(),
  followUps: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(500),
        goal: z.string().max(2_000).optional(),
        reason: z.string().max(2_000).optional(),
      }),
    )
    .max(50)
    .optional(),
})
export type RunReport = z.infer<typeof runReport>

/** An empty report, e.g. for a run that failed before the agent spoke. */
export function emptyRunReport(summary = ""): RunReport {
  return {
    summary,
    filesChanged: [],
    verify: { status: "not_run" },
    openQuestions: [],
    nextStep: null,
  }
}

export const runCompletePath = (runId: string) =>
  `/v1/runs/${encodeURIComponent(runId)}/complete`
export const RUN_COMPLETE_ROUTE = "/v1/runs/:runId/complete"

function validPrelaunchStop(body: { stopReason: string; report?: { safePoint?: z.infer<typeof runSafePoint> } }) {
  return body.report?.safePoint?.session !== 'not_started' || body.stopReason === 'cancelled'
}

/** What the daemon sends: always with a report. */
export const runCompletion = z.object({
  stopReason: runStopReason,
  report: runReport,
  failureDetails: runFailureSchema.optional(),
}).refine(validPrelaunchStop, { path: ['report', 'safePoint'], message: 'Only cancellation can report an unstarted session' })
export type RunCompletion = z.infer<typeof runCompletion>

/**
 * What the route accepts. A submission must carry its report (the verify
 * result decides whether it reaches review); other endings may omit it.
 */
export const runCompleteRequest = z
  .object({ stopReason: runStopReason, report: runReport.optional(), failureDetails: runFailureSchema.optional() })
  .refine(validPrelaunchStop, { path: ['report', 'safePoint'], message: 'Only cancellation can report an unstarted session' })
  .refine((body) => body.stopReason !== "submitted" || body.report, {
    message: "A submitted run needs a report.",
    path: ["report"],
  })
export type RunCompleteRequest = z.infer<typeof runCompleteRequest>

/**
 * A submission goes to review unless its verify failed. One without a verify
 * command (`not_run`) is reviewed by a person, who decides what it is worth;
 * a failed verify goes back to the agent instead.
 */
export function reachesReview(
  stopReason: RunStopReason,
  report: Pick<RunReport, "verify"> | undefined,
): boolean {
  return (
    stopReason === "submitted" && !!report && report.verify.status !== "failed"
  )
}

export interface RunCompleteResponse {
  run: { id: string; status: string; stopReason: RunStopReason }
  issue: {
    id: string
    status: string
    waitingOn: string
    waitReason: string | null
  }
  /** True when this exact completion had already been recorded. */
  replayed: boolean
}

import { CodedError, type CodedErrorOptions } from "@mikka/protocol/coded-error";
import { z } from "zod";

export const FACTORY_CONTRACT_VERSION = 1 as const;
export const FACTORY_STAGES = [
  "clarify",
  "spec",
  "execute",
  "review",
  "verify",
  "approval",
  "publish",
  "monitor",
] as const;
export const FACTORY_STATUSES = [
  "pending",
  "running",
  "waiting",
  "passed",
  "failed",
  "blocked",
  "cancelled",
  "revoked",
] as const;
export type FactoryStage = (typeof FACTORY_STAGES)[number];
export type FactoryStatus = (typeof FACTORY_STATUSES)[number];
export const FACTORY_OUTCOMES = [
  "answer",
  "pull_request",
  "deliverable",
  "detect",
] as const;
export type FactoryOutcome = (typeof FACTORY_OUTCOMES)[number];
const canonicalUuid = z.uuid().transform((value) => value.toLowerCase());
const reason = z.string().trim().min(1).max(4000);
export const routeSchema = z
  .object({
    issueId: canonicalUuid,
    eventId: canonicalUuid,
    // The source is an existing authenticated Coordinator event, not a new inbox.
    sourceEventId: canonicalUuid,
    rationale: reason,
    missingInformation: z.array(reason).max(20).default([]),
    missingPermissions: z.array(reason).max(20).default([]),
    needsSpec: z.boolean().default(false),
    outcome: z.enum(FACTORY_OUTCOMES).optional(),
  })
  .strict();
export type FactoryRoute = z.infer<typeof routeSchema>;
export function routeStage(
  route: Pick<
    FactoryRoute,
    "missingInformation" | "missingPermissions" | "needsSpec"
  > & { outcome?: FactoryOutcome },
): FactoryStage {
  if (route.missingInformation.length || route.missingPermissions.length) return "clarify";
  if (route.outcome === "answer") return "execute";
  return route.needsSpec ? "spec" : "execute";
}
export const bindingSchema = z
  .object({
    taskId: canonicalUuid,
    issueId: canonicalUuid,
    attemptId: canonicalUuid,
    revision: z.number().int().positive(),
    candidateId: canonicalUuid.nullable(),
  })
  .strict();
export type FactoryBinding = z.infer<typeof bindingSchema>;
/** Request fence. taskId identifies the owned task; every lifecycle change
 * increments revision. Legacy display fields are accepted but not authority. */
export const revisionBindingSchema = z.object({
  taskId: canonicalUuid,
  revision: z.number().int().positive(),
});
export type FactoryRevisionBinding = z.infer<typeof revisionBindingSchema>;
export type FactoryBindingInput = FactoryRevisionBinding & Partial<Omit<FactoryBinding, keyof FactoryRevisionBinding>>;
export const candidateSchema = z
  .object({
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    repository: reason,
    environment: reason,
    scope: reason,
  })
  .strict();
/** Report/deliverable candidates never acquire repository publication authority. */
export const factoryCandidateSchema = z.union([
  candidateSchema,
  candidateSchema.extend({ kind: z.literal('report') }),
  candidateSchema.extend({ kind: z.literal('deliverable'), sha: z.null() }),
])
export const evidenceSchema = z
  .object({
    // References to existing, access controlled artifacts. No embedded logs or credentials.
    artifact: z.string().min(1).max(2000),
    kind: z.enum(["log", "report", "screenshot", "video", "request"]),
    runId: canonicalUuid,
    sessionId: z.string().min(1).max(1000),
    candidateId: canonicalUuid.nullable(),
    sha: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .nullable(),
    environment: reason,
    recordedAt: z.iso.datetime(),
  })
  .strict();
export type FactoryEvidence = z.infer<typeof evidenceSchema>;
export const changeSchema = z.discriminatedUnion("action", [
  z
    .object({ action: z.literal("adopt_retry"), runId: canonicalUuid, reason })
    .strict(),
  z
    .object({
      action: z.literal("resolve"),
      sourceEventId: canonicalUuid,
      rationale: reason,
      missingInformation: z.array(reason).max(20),
      missingPermissions: z.array(reason).max(20),
      needsSpec: z.boolean(),
    })
    .strict(),
  z.object({ action: z.literal("bind_run"), runId: z.uuid() }).strict(),
  z
    .object({
      action: z.literal("candidate"),
      candidate: factoryCandidateSchema,
      runId: canonicalUuid,
    })
    .strict(),
  z
    .object({
      action: z.literal("finish"),
      status: z.enum(["passed", "failed", "blocked", "waiting"]),
      reason,
      evidence: z.array(evidenceSchema).max(100).default([]),
      output: z.record(z.string(), z.unknown()).default({}),
    })
    .strict(),
  z
    .object({
      action: z.literal("advance"),
      stage: z.enum(FACTORY_STAGES),
      reason,
    })
    .strict(),
  z.object({ action: z.literal("retry"), reason }).strict(),
  z.object({ action: z.literal("retry_publication"), publicationId: canonicalUuid, reason }).strict(),
  z.object({ action: z.literal("repair"), reason }).strict(),
  z.object({ action: z.literal("cancel"), reason, internal: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("revoke"), reason }).strict(),
]);
export type FactoryChange = z.infer<typeof changeSchema>;
export class FactoryError extends CodedError {
  constructor(code: string, options?: CodedErrorOptions) {
    super(code, options);
    this.name = "FactoryError";
  }
}

/** Frozen by the host on creation, never accepted from route/change input.
 * Missing means the existing execute/review/verify contract, including its receipts. */
export function factoryFlowVersion(task: { route?: unknown }): 1 | 2 {
  return task.route && typeof task.route === 'object' && 'flowVersion' in task.route && task.route.flowVersion === 2 ? 2 : 1;
}

/** Frozen by the host on creation; missing or invalid values fail closed to 'detect'. */
export function factoryOutcome(task: { route?: unknown }): FactoryOutcome {
  const raw = task.route && typeof task.route === 'object' && 'outcome' in task.route ? task.route.outcome : undefined;
  return typeof raw === 'string' && (FACTORY_OUTCOMES as readonly string[]).includes(raw) ? raw as FactoryOutcome : 'detect';
}

/** Only repository-backed outcomes may write or merge to GitHub; 'answer' and 'deliverable' fail closed. */
export function factoryOutcomeAllowsGitHubWrite(outcome: FactoryOutcome): boolean {
  return outcome === 'pull_request' || outcome === 'detect';
}

export function nextStage(stage: FactoryStage, flowVersion: 1 | 2 = 1, reviewed = false): FactoryStage | undefined {
  if (flowVersion === 2 && (stage === 'review' || (stage === 'execute' && reviewed))) return 'approval';
  return FACTORY_STAGES[FACTORY_STAGES.indexOf(stage) + 1];
}

/**
 * Warp Factory unified stage transition (ADR 2026-12-25-0600):
 * - `outcome === 'answer'` skips spec/review/approval and short-circuits from `execute` directly to `undefined` (terminal completion).
 * - Engineering outcomes (`pull_request`, `deliverable`, `detect`) preserve the existing single-review / handoff contract.
 */
export function nextStageForOutcome(
  stage: FactoryStage,
  options: { flowVersion?: 1 | 2; outcome?: FactoryOutcome; reviewed?: boolean } = {},
): FactoryStage | undefined {
  if (options.outcome === 'answer') {
    if (stage === 'clarify' || stage === 'spec') return 'execute';
    return undefined;
  }
  return nextStage(stage, options.flowVersion ?? 1, options.reviewed ?? false);
}

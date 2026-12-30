import { CodedError, type CodedErrorOptions } from "@mikka/protocol/coded-error";
import { z } from "zod";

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
export function factoryBinding(task: Omit<FactoryBinding, "taskId"> & { id: string }): FactoryBinding {
  return {
    taskId: task.id,
    issueId: task.issueId,
    attemptId: task.attemptId,
    revision: task.revision,
    candidateId: task.candidateId,
  };
}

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
const factoryCandidateSchema = z.union([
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
export const factoryRetrySchema = z.object({ action: z.literal("retry"), reason }).strict();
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
  factoryRetrySchema,
  z.object({ action: z.literal("retry_publication"), publicationId: canonicalUuid, reason }).strict(),
  z.object({ action: z.literal("repair"), reason }).strict(),
  z.object({ action: z.literal("cancel"), reason, internal: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("revoke"), reason }).strict(),
]);
export type FactoryChange = z.infer<typeof changeSchema>;
export type FactoryFinish = Extract<FactoryChange, { action: "finish" }>;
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
  if (stage === 'publish') return undefined;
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

export const FACTORY_EXECUTION_ENTRYPOINTS = [
  'thread',
  'side_thread',
  'fork',
  'group_chat',
  'automation',
  'web_subagent',
] as const;

export type FactoryOutcomeResolutionInput =
  | {
      entrypoint: 'side_thread';
      requestedOutcome?: FactoryOutcome;
      hasQuestion?: boolean;
      readOnly?: boolean;
      hasRepository?: boolean;
    }
  | {
      entrypoint: 'fork';
      requestedOutcome?: FactoryOutcome;
      parentOutcome?: FactoryOutcome;
      readOnly?: boolean;
      hasRepository?: boolean;
    }
  | {
      entrypoint: 'group_chat';
      action: 'reply' | 'clarify' | 'observe' | 'ignore' | 'delegate';
      requestedOutcome?: FactoryOutcome;
      readOnly?: boolean;
      hasRepository?: boolean;
    }
  | {
      entrypoint: 'automation';
      taskKind: 'reminder' | 'issue_snapshot' | 'agent_read' | 'dispatch_task';
      requestedOutcome?: FactoryOutcome;
      codeReview?: boolean;
      readOnly?: boolean;
      hasRepository?: boolean;
    }
  | {
      entrypoint: 'web_subagent';
      requestedOutcome?: FactoryOutcome;
    }
  | {
      entrypoint: 'thread';
      requestedOutcome?: FactoryOutcome;
      readOnly?: boolean;
      hasRepository?: boolean;
    };

function normalizeOutcome(value: unknown): FactoryOutcome | undefined {
  return typeof value === 'string' && (FACTORY_OUTCOMES as readonly string[]).includes(value)
    ? value as FactoryOutcome
    : undefined;
}

/**
 * Authoritative Warp Factory outcome resolver shared across every execution entrypoint
 * (threads, side threads, forks, group chats, automations, and web subagents).
 *
 * Fail-closed invariants:
 * - Non-delegated group chat turns, side Q&A threads, read-only automations (`reminder`,
 *   `issue_snapshot`, `agent_read`), code-review automations, and read-only executions
 *   always resolve to `'answer'` (skipping spec/review/approval and sealing GitHub writes).
 * - Web subagents operate in a browser sandbox and never acquire GitHub write outcomes
 *   (`'pull_request'` / `'detect'` fail closed to `'answer'`).
 */
export function resolveFactoryOutcome(input: FactoryOutcomeResolutionInput): FactoryOutcome {
  const requested = normalizeOutcome(input.requestedOutcome);
  switch (input.entrypoint) {
    case 'web_subagent':
      return requested === 'deliverable' ? 'deliverable' : 'answer';
    case 'side_thread':
      if (input.readOnly || input.hasQuestion) return 'answer';
      if (requested) {
        if (!input.hasRepository && factoryOutcomeAllowsGitHubWrite(requested)) return 'answer';
        return requested;
      }
      return 'answer';
    case 'fork': {
      if (input.readOnly) return 'answer';
      const candidate = requested ?? normalizeOutcome(input.parentOutcome);
      if (candidate) {
        if (!input.hasRepository && factoryOutcomeAllowsGitHubWrite(candidate)) return 'deliverable';
        return candidate;
      }
      return input.hasRepository ? 'detect' : 'answer';
    }
    case 'group_chat':
      if (input.action !== 'delegate') return 'answer';
      if (input.readOnly) return 'answer';
      if (requested) {
        if (!input.hasRepository && factoryOutcomeAllowsGitHubWrite(requested)) return 'deliverable';
        return requested;
      }
      return input.hasRepository ? 'detect' : 'deliverable';
    case 'automation':
      if (input.taskKind !== 'dispatch_task') return 'answer';
      if (input.codeReview || input.readOnly) return 'answer';
      if (requested) {
        if (!input.hasRepository && factoryOutcomeAllowsGitHubWrite(requested)) return 'deliverable';
        return requested;
      }
      return input.hasRepository ? 'detect' : 'deliverable';
    case 'thread':
      if (input.readOnly) return 'answer';
      if (requested) {
        if (!input.hasRepository && factoryOutcomeAllowsGitHubWrite(requested)) return 'deliverable';
        return requested;
      }
      return input.hasRepository ? 'detect' : 'answer';
  }
}

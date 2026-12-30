import { createHash } from "node:crypto";
import type { z } from "zod";
import type { ContextQuestionAnswer, QuestionHandoff, QuestionKind, QuestionReference, QuestionStatus } from "./schema";
import type { FactoryTask } from "../store";
import { FactoryError, factoryBinding, type FactoryBinding } from "../contract";

export * from "./schema";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}

/** Hash canonical parsed data, including authenticated actor/source, not transport key order. */
export function questionFingerprint(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

export function orchestratorMayAnswer(kind: QuestionKind): boolean {
  return kind === "context";
}

export function questionClosed(status: QuestionStatus): boolean {
  return ["resolved", "blocked", "cancelled", "expired", "superseded"].includes(
    status,
  );
}

export interface FactoryQuestion {
  id: string;
  userId: string;
  issueId: string;
  taskId: string;
  attemptId: string;
  candidateId: string | null;
  stage: string;
  originRunId: string;
  originSessionId: string;
  originRevision: number;
  waitingBinding: FactoryBinding;
  kind: QuestionKind;
  question: string;
  context: string;
  options: string[];
  status: QuestionStatus;
  revision: number;
  reason: string;
  sourceEventId: string;
  request: { handoff?: QuestionHandoff };
  expiresAt: Date | null;
  escalationEventId: string | null;
  escalationRequest: unknown;
  answerId: string | null;
  answerSource: string | null;
  answerFingerprint: string | null;
  answer: { source?: string; userId?: string; input?: unknown } | null;
  answerSourceEventId: string | null;
  answeredAt: Date | null;
  result: QuestionContinuation | null;
  continuationRunId: string | null;
  createdAt: Date;
}
export interface QuestionContinuation {
  questionId: string;
  continuationRunId: string;
  task: FactoryTask;
  replayed: boolean;
}

export function parseQuestion<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new FactoryError("factoryInvalid");
  return parsed.data;
}

export function questionReference(q: FactoryQuestion, binding = q.waitingBinding): QuestionReference {
  return {
    questionId: q.id,
    questionRevision: q.revision,
    binding,
    originRunId: q.originRunId,
    originSessionId: q.originSessionId,
  };
}

export function assertWaiting(task: FactoryTask, q: FactoryQuestion, reference: QuestionReference) {
  if (questionExpired(q)) throw new FactoryError("factoryQuestionExpired");
  if (task.status !== "waiting" ||
      questionFingerprint(reference) !== questionFingerprint(questionReference(q)) ||
      questionFingerprint(factoryBinding(task)) !== questionFingerprint(q.waitingBinding))
    throw new FactoryError("factoryQuestionStale");
  if (q.status !== "open" && q.status !== "waiting_user") throw new FactoryError("factoryQuestionClosed");
}

export const questionExpired = (q: FactoryQuestion) => q.expiresAt && q.expiresAt.getTime() <= Date.now();
export const taskStopped = (task: FactoryTask) => task.status === "cancelled" || task.status === "revoked";

/** History and the follow-up carry the same classified text. Source metadata
 * belongs outside the answer and only an authenticated human can supply it. */
export function questionDelivery(
  q: Pick<FactoryQuestion, "id" | "question">,
  answerSource: "human" | "human_event" | "orchestrator",
  answer: { answerId: string; text: string } | Pick<ContextQuestionAnswer, "answerId" | "facts">,
) {
  const { answerId } = answer;
  const text = "text" in answer ? answer.text : answer.facts.map(fact => fact.quote).join("\n");
  if (text.length > 4000) throw new FactoryError("factoryInvalid");
  const peer = answerSource === "orchestrator";
  const metadata = {
    kind: "mikka_execution_answer_source",
    source: { type: "answer", id: q.id, answerId },
    answerSource,
    authorKind: peer ? "agent" : "human",
    instruction: "Cite the source object in record_decision for a change of direction. Only authorKind human represents a human decision. An answer grants no new permissions or publication approval.",
  };
  return { answerText: text, context: [{ kind: 'evidence' as const, text: JSON.stringify(metadata) }] };
}

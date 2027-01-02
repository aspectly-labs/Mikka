import type { PoolClient } from "pg";
import { z } from "zod";
import { bindingSchema, factoryBinding, revisionBindingSchema } from "./contract";
import {
  approvalRequest,
  publicationRequest,
  rejectRequest,
  FactoryError,
  type FactoryActor,
} from "./approval-contract";
import { digest } from "./evidence";
import type { FactoryTask } from "./approval-dependencies";
import { checkedSkillReceipt } from "./publication-receipt";

export type ApprovalRequest = z.infer<typeof approvalRequest>;
export type Rejection = z.infer<typeof rejectRequest> & { operation: "reject" };

export const principalId = (actor: FactoryActor) =>
  actor.sessionId ? `session:${actor.sessionId}` : `owner:${actor.userId}`;

export const awaitingApproval = (task: FactoryTask) =>
  task.stage === "approval" && ["pending", "waiting"].includes(task.status);

export function fail(code: string): never {
  throw new FactoryError(code);
}

export function checkReplay(
  prior: { request: unknown; principalId: string },
  actor: FactoryActor,
  req: Rejection | ApprovalRequest,
) {
  if (prior.principalId !== principalId(actor) || digest(prior.request) !== digest(req))
    fail("factoryReplayMismatch");
}

export function parseRequest<T>(schema: z.ZodType<T>, input: unknown) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) fail("factoryInvalid");
  return parsed.data;
}

export const reconciliationRequest = publicationRequest.extend({
  publicationId: z.uuid(),
  binding: z.union([bindingSchema, revisionBindingSchema.strict()]),
});

export const approvalOutputSchema = z
  .object({ approvalId: z.uuid(), publicationId: z.uuid().optional() })
  .strict();

/** The human-only route supplies a verified browser/native session. Recheck
 * its owner and expiry under the transaction lock, independently of sign-in
 * method. Linked OAuth accounts and delegated credentials are not this proof. */
export async function humanApproval(
  tx: PoolClient,
  actor: { userId: string; sessionId?: string | null },
) {
  if (!actor.userId || !actor.sessionId) fail("factoryHumanRequired");
  const { rows } = await tx.query(
    `SELECT s.id FROM "session" s WHERE s.id=$1 AND s."userId"=$2 AND s."expiresAt">clock_timestamp() FOR SHARE`,
    [actor.sessionId, actor.userId],
  );
  if (!rows.length) fail("factoryHumanRequired");
}

export async function boundApproval(tx: PoolClient, task: FactoryTask, id: string) {
  const { rows: [a] } = await tx.query(
    `SELECT request,"eventId",action,target,candidate,"approvedRevision","attemptId","publishRevision","publishAttemptId",
            "userId","humanSessionId","expiresAt"
       FROM factory_approvals WHERE id=$1 AND "taskId"=$2 AND "userId"=$3 AND "candidateId"=$4
      AND "revokedAt" IS NULL AND "principalId"='session:' || "humanSessionId" FOR SHARE`,
    [id, task.id, task.userId, task.candidateId],
  );
  const approved = approvalRequest.safeParse(a?.request);
  if (
    !approved.success || approved.data.eventId !== a.eventId ||
    approved.data.binding.taskId !== task.id || approved.data.binding.revision !== a.approvedRevision ||
    approved.data.action !== a.action || approved.data.target !== a.target ||
    digest(approved.data.candidate) !== digest(a.candidate) ||
    (task.stage === "approval"
      ? a.approvedRevision !== task.revision || a.attemptId !== task.attemptId
      : a.publishRevision !== task.revision - 1 || a.publishAttemptId !== task.attemptId)
  )
    fail("factoryApprovalInvalid");
  return a;
}

/** Both reads verify the committed activation. Neither can start or finish one. */
export async function recordedActivation(
  tx: PoolClient,
  task: FactoryTask,
  requested: z.infer<typeof reconciliationRequest> | (ApprovalRequest & { approvalId: string }),
) {
  const { approvalId, action, target, targetEnvironment } = requested;
  const { rows: [p] } = await tx.query(
    `SELECT id,"candidateId","eventId",action,target,request,receipt,result,"createdAt"
       FROM factory_publications WHERE "taskId"=$1 AND "approvalId"=$2
         AND status='succeeded' AND "finishedAt" IS NOT NULL FOR SHARE`,
    [task.id, approvalId],
  );
  if (!p || ("publicationId" in requested && p.id !== requested.publicationId))
    fail("factoryPublicationReceiptRequired");
  if (task.stage !== "publish" || task.status !== "passed" || task.candidateId !== p.candidateId)
    fail("factoryStale");
  const approval = await boundApproval(tx, task, approvalId);
  const binding = factoryBinding(task);
  const published = { ...binding, revision: approval.publishRevision };
  if ("publicationId" in requested) {
    // Readers can use the completed binding from approve or the publication's exact ledger binding.
    const input = requested.binding;
    if ((input.revision !== binding.revision && input.revision !== published.revision) ||
        ("attemptId" in input && digest(input) !== digest({ ...binding, revision: input.revision })))
      fail("factoryStale");
  }
  const request = { binding: published, approvalId, eventId: p.eventId, action, target, targetEnvironment };
  if (digest(p.request) !== digest(request) || p.action !== action || p.target !== target ||
      approval.action !== action || approval.target !== target || approval.request.targetEnvironment !== targetEnvironment)
    fail("factoryReplayMismatch");
  const receipt = checkedSkillReceipt(p.receipt, {
    idempotencyKey: p.id,
    candidate: approval.candidate,
    authorization: { ...request, ownerId: task.userId, humanSessionId: approval.humanSessionId,
      expiresAt: approval.expiresAt.toISOString() },
  });
  const result = { publicationId: p.id as string, receipt, binding };
  if (Date.parse(receipt.verifiedTarget.observedAt) < p.createdAt.getTime() || digest(p.result) !== digest(result))
    fail("factoryPublicationReceiptMismatch");
  return result;
}

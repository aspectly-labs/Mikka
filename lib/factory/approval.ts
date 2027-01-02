import type { Pool } from "pg";
import { z } from "zod";
import type { SkillActivationDependencies } from "../self-improvement/activation";
import { acceptedDeliverableFor } from "./acceptance";
import {
  executeApprovalRejection,
  executeSkillApproval,
  readApprovalEvidence,
  readApprovalLedger,
  withOwnedApprovalTask,
  type ApprovalContext,
} from "./approval-commands";
import { approvalRequest, type FactoryActor } from "./approval-contract";
import type {
  FactoryApprovalStore,
  FactoryAuthorize,
  FactoryGate,
} from "./approval-dependencies";
import {
  approvalOutputSchema,
  boundApproval,
  fail,
  humanApproval,
  parseRequest,
  reconciliationRequest,
  recordedActivation,
} from "./approval-verification";
import { approvalEvidence, digest } from "./evidence";
import { mergedFor } from "./merge";
import { skillReceipt } from "./publication-receipt";

export function createFactoryApprovalGates() {
  const approvalGate: FactoryGate = async (tx, task, _attempt, change) => {
    if (task.stage !== "approval") return false;
    const deliverableId = change.output.deliverableAcceptanceId;
    if (deliverableId !== undefined) return acceptedDeliverableFor(tx, task, deliverableId);
    // #528: a code candidate is accepted by the person's merge of its PR.
    const mergeId = change.output.mergeId;
    if (mergeId !== undefined) return mergedFor(tx, task, mergeId);
    const parsed = approvalOutputSchema.safeParse(change.output);
    if (!parsed.success || parsed.data.publicationId) return false;
    const a = await boundApproval(tx, task, parsed.data.approvalId);
    const current = await approvalEvidence(tx, task);
    if (digest(current.manifest.candidate) !== digest(a.candidate)) fail("factoryApprovalInvalid");
    await humanApproval(tx, { userId: a.userId, sessionId: a.humanSessionId });
    return digest(change.evidence) === digest(current.evidence);
  };
  const publishGate: FactoryGate = async (tx, task, _attempt, change) => {
    if (task.stage !== "publish") return false;
    const mergeId = change.output.mergeId;
    if (mergeId !== undefined) return mergedFor(tx, task, mergeId);
    const parsed = approvalOutputSchema.safeParse(change.output);
    if (!parsed.success || !parsed.data.publicationId) return false;
    // The receipt and activation share the transaction with this transition.
    const { rows: [p] } = await tx.query(
      `SELECT p.receipt,p."createdAt" FROM factory_publications p JOIN factory_approvals a ON a.id=p."approvalId" AND a."taskId"=p."taskId"
        WHERE p.id=$1 AND p."approvalId"=$2 AND p."taskId"=$3 AND p."candidateId"=$4 AND p.status='succeeded' AND p.receipt IS NOT NULL
          AND a."publishAttemptId"=$5 AND a."publishRevision"=$6 AND a."userId"=$7
          AND a."candidateId"=p."candidateId" AND a."revokedAt" IS NULL`,
      [
        parsed.data.publicationId,
        parsed.data.approvalId,
        task.id,
        task.candidateId,
        task.attemptId,
        task.revision,
        task.userId,
      ],
    );
    const receipt = skillReceipt.safeParse(p?.receipt);
    return (
      receipt.success && receipt.data.verifiedTarget.operationId === parsed.data.publicationId &&
      new Date(receipt.data.verifiedTarget.observedAt).getTime() >= p.createdAt.getTime()
    );
  };

  return { approval: approvalGate, publish: publishGate };
}

export const { approval: approvalGate, publish: publishGate } = createFactoryApprovalGates();

export function createFactoryApprovals(
  pool: Pool,
  authorize: FactoryAuthorize,
  store: FactoryApprovalStore,
  skills?: SkillActivationDependencies,
) {
  const ctx: ApprovalContext = { pool, authorize, store, skills };

  return {
    // The approval route validates task IDs. Capture has a separate media route.
    ledger: (actor: FactoryActor, taskId: string) => readApprovalLedger(ctx, actor, taskId),
    artifact: (actor: FactoryActor, taskId: string, artifact: string) =>
      withOwnedApprovalTask(ctx, actor, taskId, async (tx, task) => {
        const { selected } = await approvalEvidence(tx, task, artifact);
        return selected ?? fail("factoryArtifactMissing");
      }, true),
    /** A current evidence capture, behind the same ownership and source fences as every acceptance read. */
    async capture(actor: FactoryActor, taskId: string, captureId: string) {
      if (!z.uuid().safeParse(taskId).success || !z.uuid().safeParse(captureId).success)
        fail("factoryNotFound");
      return withOwnedApprovalTask(ctx, actor, taskId, async (tx, task) => {
        const current = await approvalEvidence(tx, task);
        if (!current.captures.some(a => a.captureId === captureId)) fail("factoryArtifactMissing");
        return { ownerId: task.userId, captureId };
      }, true);
    },
    evidence: (actor: FactoryActor, taskId: string) => readApprovalEvidence(ctx, actor, taskId),
    async approve(actor: FactoryActor, input: unknown) {
      return executeSkillApproval(ctx, actor, parseRequest(approvalRequest, input));
    },
    /** Human "request changes" on the candidate awaiting approval. */
    reject: (actor: FactoryActor, input: unknown) => executeApprovalRejection(ctx, actor, input),
    async reconcile(actor: FactoryActor, input: unknown) {
      const req = parseRequest(reconciliationRequest, input);
      return withOwnedApprovalTask(ctx, actor, req.binding.taskId, (tx, task) => recordedActivation(tx, task, req));
    },
  };
}

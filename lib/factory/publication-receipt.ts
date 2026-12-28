import { z } from "zod";
import { type candidateSchema, FactoryError } from "./approval-contract";

/** This is the write boundary for the one real publication effect left in Factory.
 * Historical provider receipts remain opaque ledger data: never replay them here. */
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const skillPublicationReceipt = z.strictObject({
  reference: z.string().min(1).max(2000),
  verifiedTarget: z.strictObject({
    kind: z.literal("skill-activation"), operationId: z.uuid(),
    target: z.literal("mikka-builtin:run-report"), environment: z.enum(["preview","production"]),
    repository: z.string().min(1).max(4000), sha: z.string().regex(/^[a-f0-9]{40}$/),
    reference: z.string().min(1).max(2000), observedAt: z.iso.datetime(),
    skill: z.strictObject({ version: z.literal(1), publicationId: z.uuid(), bindingHash: sha256,
      versionId: z.uuid(), sha256, proposalId: z.uuid(), evaluationId: z.uuid() }),
  }),
});
export type SkillPublicationReceipt = z.infer<typeof skillPublicationReceipt>;

export function verifySkillPublication(
  input: unknown, candidate: z.infer<typeof candidateSchema>, action: string,
  target: string, environment: string, publicationId?: string, bindingHash?: string,
): SkillPublicationReceipt {
  const receipt = skillPublicationReceipt.safeParse(input);
  if (!receipt.success) throw new FactoryError("factoryPublicationReceiptMismatch");
  const proof = receipt.data.verifiedTarget;
  if (action !== "activate_skill" || proof.target !== target || proof.environment !== environment
    || proof.repository !== candidate.repository || proof.sha !== candidate.sha
    || proof.reference !== receipt.data.reference || proof.operationId !== publicationId
    || proof.skill.publicationId !== publicationId || proof.skill.bindingHash !== bindingHash)
    throw new FactoryError("factoryPublicationReceiptMismatch");
  return receipt.data;
}

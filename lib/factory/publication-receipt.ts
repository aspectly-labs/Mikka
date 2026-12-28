import { z } from "zod";
import { FactoryError, skillTarget } from "./approval-contract";
import { publicationBindingHash, type PublicationInput } from "./publication-operation";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const reference = z.string().min(1).max(2000);
export const skillReceipt = z.strictObject({
  reference,
  verifiedTarget: z.strictObject({
    kind: z.literal("skill-activation"),
    operationId: z.uuid(),
    target: skillTarget.shape.target,
    environment: skillTarget.shape.targetEnvironment,
    repository: z.string().min(1).max(4000),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    reference,
    observedAt: z.iso.datetime(),
    skill: z.strictObject({
      version: z.literal(1),
      publicationId: z.uuid(),
      bindingHash: sha256,
      versionId: z.uuid(),
      sha256,
      proposalId: z.uuid(),
      evaluationId: z.uuid(),
    }),
  }),
});
export type SkillReceipt = z.infer<typeof skillReceipt>;

export function checkedSkillReceipt(value: unknown, input: PublicationInput): SkillReceipt {
  const receipt = skillReceipt.safeParse(value);
  if (!receipt.success) throw new FactoryError("factoryPublicationReceiptMismatch");
  const { verifiedTarget: v, reference } = receipt.data;
  if (
    input.authorization.action !== "activate_skill" ||
    v.target !== input.authorization.target ||
    v.environment !== input.authorization.targetEnvironment ||
    v.operationId !== input.idempotencyKey ||
    v.skill.publicationId !== input.idempotencyKey ||
    v.skill.bindingHash !== publicationBindingHash(input) ||
    v.repository !== input.candidate.repository ||
    v.sha !== input.candidate.sha ||
    v.reference !== reference
  )
    throw new FactoryError("factoryPublicationReceiptMismatch");
  return receipt.data;
}

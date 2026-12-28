import { z } from "zod";
import { candidateSchema, FactoryError } from "./approval-contract";

const provider = z
  .object({
    version: z.literal(2),
    name: z.literal("vercel"),
    teamId: z.string().regex(/^team_[\w]+$/),
    projectId: z.string().regex(/^prj_[\w]+$/),
    deploymentId: z.string().regex(/^dpl_[\w]+$/),
    environment: z.enum(["preview", "production"]),
    publicationId: z.uuid(),
    bindingHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

const skillActivationProof = z
  .object({
    version: z.literal(1),
    publicationId: z.uuid(),
    bindingHash: z.string().regex(/^[a-f0-9]{64}$/),
    versionId: z.uuid(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    proposalId: z.uuid(),
    evaluationId: z.uuid(),
  })
  .strict();

const verifiedPublicationTarget = z
  .object({
    kind: z.enum([
      "local-artifact",
      "preview-deployment",
      "production-deployment",
      "merge",
      "skill-activation",
    ]),
    operationId: z.string().min(1).max(2000),
    target: z.string().min(1).max(2000),
    environment: z.string().min(1).max(4000),
    repository: z.string().min(1).max(4000),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    reference: z.string().min(1).max(2000),
    observedAt: z.iso.datetime(),
    provider: provider.optional(),
    skill: skillActivationProof.optional(),
  })
  .strict();
export const publicationAdapterReceipt = z
  .object({
    reference: z.string().min(1).max(2000),
    verifiedTarget: verifiedPublicationTarget,
  })
  .strict();
export type PublicationAdapterReceipt = z.infer<
  typeof publicationAdapterReceipt
>;

export function assertPublicationTarget(
  receipt: PublicationAdapterReceipt,
  candidate: z.infer<typeof candidateSchema>,
  action: string,
  target: string,
  targetEnvironment: string,
  publicationId?: string,
  expectedBindingHash?: string,
) {
  const v = receipt.verifiedTarget;
  if (
    (action === "activate_skill") !== (v.kind === "skill-activation") ||
    (action !== "activate_skill" && v.skill !== undefined)
  )
    throw new FactoryError("factoryPublicationReceiptMismatch");
  if (action === "activate_skill") {
    const proof = skillActivationProof.safeParse(v.skill);
    if (
      !proof.success ||
      !publicationId ||
      v.operationId !== publicationId ||
      proof.data.publicationId !== publicationId ||
      !expectedBindingHash ||
      proof.data.bindingHash !== expectedBindingHash ||
      target !== "mikka-builtin:run-report" ||
      !["preview", "production"].includes(targetEnvironment)
    )
      throw new FactoryError("factoryPublicationReceiptMismatch");
  }

  if (
    v.target !== target ||
    !targetEnvironment ||
    v.environment !== targetEnvironment ||
    v.repository !== candidate.repository ||
    v.sha !== candidate.sha ||
    v.reference !== receipt.reference ||
    (action === "merge" ? v.kind !== "merge" : v.kind === "merge")
  )
    throw new FactoryError("factoryPublicationReceiptMismatch");
  if (
    v.kind === "local-artifact" &&
    (action !== "deploy_preview" ||
      !/^local(?:-|$)/.test(v.environment) ||
      !v.reference.startsWith(`local-artifact:${v.operationId}:sha256:`) ||
      (publicationId && v.operationId !== publicationId))
  )
    throw new FactoryError("factoryPublicationReceiptMismatch");
  if (v.kind === "preview-deployment" || v.kind === "production-deployment") {
    const url = URL.parse(v.reference);
    if (
      !url ||
      action !==
        (v.kind === "production-deployment"
          ? "deploy_production"
          : "deploy_preview") ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new FactoryError("factoryPublicationReceiptMismatch");
  }
  if (
    v.kind === "production-deployment" ||
    target.startsWith("vercel:") ||
    v.provider
  ) {
    const p = v.provider;
    if (
      !p ||
      v.kind !== `${p.environment}-deployment` ||
      v.environment !== p.environment ||
      v.target !== `vercel:${p.teamId}:${p.projectId}:${p.environment}` ||
      v.operationId !== p.deploymentId ||
      (publicationId && p.publicationId !== publicationId) ||
      !/^https:\/\/[a-z0-9][a-z0-9.-]*\.vercel\.app$/.test(v.reference) ||
      v.reference.includes("-git-")
    )
      throw new FactoryError("factoryPublicationReceiptMismatch");
  }
}

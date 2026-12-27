import type { FactoryPublicationReceiptV2 } from "./publication-receipt";
import type { MonitorAudit } from "./monitor-probe";
import { FACTORY_HEALTH_PATH } from "./vercel-monitor";

type Observation = Pick<MonitorAudit, "version" | "startedAt" | "finishedAt" | "kind" | "provider" | "health" |
  "repository" | "observedSha" | "observedTarget" | "observedEnvironment" | "observedOperationId" | "observedReference">;

/** Check the persisted host observation directly. Authorization and ancestry belong to the locked consumer. */
export function validateMonitorV2Observation(
  receipt: FactoryPublicationReceiptV2,
  observation: Observation,
  configuredProductionOrigin: string,
): "healthy" | "unhealthy" | "blocked" {
  const r = receipt.verifiedTarget, p = r.provider;
  const { provider, health } = observation;
  const production = receipt.action === "deploy_production";
  if (receipt.version !== 2 || !["deploy_preview", "deploy_production"].includes(receipt.action) || !p ||
      r.kind !== (production ? "production-deployment" : "preview-deployment") ||
      r.environment !== (production ? "production" : "preview") ||
      r.environment !== receipt.targetEnvironment || r.target !== receipt.target ||
      r.sha !== receipt.candidate.sha || r.repository !== receipt.candidate.repository ||
      r.reference !== receipt.reference || p.publicationId !== receipt.publicationId ||
      p.version !== 2 || p.name !== "vercel" || p.environment !== r.environment ||
      p.deploymentId !== r.operationId || r.target !== `vercel:${p.teamId}:${p.projectId}:${p.environment}`)
    return "blocked";
  if (observation.version !== 2 || !provider || health?.path !== FACTORY_HEALTH_PATH ||
      observation.kind !== r.kind || observation.repository !== r.repository ||
      observation.observedOperationId !== r.operationId || observation.observedTarget !== r.target ||
      observation.observedEnvironment !== r.environment || observation.observedSha !== r.sha ||
      observation.observedReference !== r.reference) return "blocked";
  for (const key of ["version", "name", "teamId", "projectId", "deploymentId", "environment", "publicationId", "bindingHash"] as const)
    if (provider[key] !== p[key]) return "blocked";
  const published = Date.parse(receipt.publishedAt), started = Date.parse(observation.startedAt), finished = Date.parse(observation.finishedAt);
  if (![published, started, finished].every(Number.isFinite) || started < published || finished < started) return "blocked";
  const checks = [{ status: health.immutableStatus, valid: health.immutableBodyValid }];
  if (production) {
    if (!configuredProductionOrigin.startsWith("https://") || health.aliasOrigin !== configuredProductionOrigin ||
        health.aliasBefore !== p.deploymentId || health.aliasAfter !== p.deploymentId || health.aliasStatus === null) return "blocked";
    checks.push({ status: health.aliasStatus, valid: health.aliasBodyValid ?? undefined });
  } else if (health.aliasOrigin !== null || health.aliasBefore !== null || health.aliasAfter !== null ||
      health.aliasStatus !== null || health.aliasBodyValid != null) return "blocked";
  if (checks.some(({ status, valid }) => status === 200 ? typeof valid !== "boolean" : !(status >= 500 && status <= 599))) return "blocked";
  return checks.every(({ status, valid }) => status === 200 && valid) ? "healthy" : "unhealthy";
}

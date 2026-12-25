import { digest } from "./evidence";
import { MIKKA_PRODUCTION_ORIGIN } from "./vercel-monitor";
import { validateMonitorV2Observation, type MonitorV2Observation } from "./monitor-v2-binding";
import type { MonitorAudit, MonitorPublication } from "./monitor-probe";

export function skillAuditMatches(a: MonitorAudit, r: MonitorPublication) {
  if (!a.skill || !a.skill.mountReceiptId || a.skill.runId !== a.runId) return false;
  const { runId: _runId, mountReceiptId: _receiptId, ...proof } = a.skill;
  return digest(proof) === digest(r.verifiedTarget.skill);
}

function probeIdentityMatches(a: MonitorAudit, r: MonitorPublication) {
  return (
    a.observedSha === r.candidate.sha &&
    a.observedTarget === r.target &&
    a.observedEnvironment === r.targetEnvironment &&
    a.observedOperationId === r.verifiedTarget.operationId &&
    a.observedReference === r.reference
  );
}

export function buildMonitorV2Observation(a: MonitorAudit, r: MonitorPublication): MonitorV2Observation | undefined {
  if (
    !a.health ||
    !a.provider ||
    (a.health.immutableStatus === 200 && typeof a.health.immutableBodyValid !== "boolean") ||
    (r.action === "deploy_production" && a.health.aliasStatus === 200 && typeof a.health.aliasBodyValid !== "boolean")
  )
    return;
  return {
    startedAt: a.startedAt,
    finishedAt: a.finishedAt,
    target: {
      ...r.verifiedTarget,
      kind: a.kind,
      operationId: a.observedOperationId,
      target: a.observedTarget,
      environment: a.observedEnvironment,
      sha: a.observedSha,
      reference: a.observedReference,
      observedAt: a.finishedAt,
      provider: a.provider,
    },
    health: {
      immutableStatus: a.health.immutableStatus,
      immutableBodyValid: a.health.immutableBodyValid ?? false,
      aliasStatus: a.health.aliasStatus,
      aliasBodyValid: a.health.aliasBodyValid ?? null,
    },
    alias:
      r.action === "deploy_production" && a.health.aliasOrigin && a.health.aliasBefore && a.health.aliasAfter
        ? { origin: a.health.aliasOrigin, before: a.health.aliasBefore, after: a.health.aliasAfter }
        : null,
  };
}

function boundMonitorOutcome(a: MonitorAudit, r: MonitorPublication) {
  const observation = buildMonitorV2Observation(a, r);
  return observation ? validateMonitorV2Observation(r, observation, MIKKA_PRODUCTION_ORIGIN) : "blocked";
}

export function evaluateMonitorProbePassed(a: MonitorAudit, r: MonitorPublication) {
  if (r.verifiedTarget.provider && boundMonitorOutcome(a, r) !== "healthy") return false;
  return (
    evaluateMonitorPublicationSupported(r) &&
    (!r.verifiedTarget.provider ||
      (a.provider !== undefined &&
        a.version === 2 &&
        digest(a.provider) === digest(r.verifiedTarget.provider) &&
        a.health?.path === "/mikka/api/health" &&
        a.health.immutableStatus === 200 &&
        (r.action === "deploy_production"
          ? a.health.aliasOrigin === MIKKA_PRODUCTION_ORIGIN &&
            a.health.aliasBefore === r.verifiedTarget.operationId &&
            a.health.aliasAfter === r.verifiedTarget.operationId &&
            a.health.aliasStatus === 200
          : a.health.aliasOrigin === null &&
            a.health.aliasBefore === null &&
            a.health.aliasAfter === null &&
            a.health.aliasStatus === null))) &&
    (!r.verifiedTarget.skill || skillAuditMatches(a, r)) &&
    a.exitCode === 0 &&
    !a.signal &&
    !a.timedOut &&
    !a.errorCode &&
    probeIdentityMatches(a, r)
  );
}

export function evaluateMonitorProbeFailed(a: MonitorAudit, r: MonitorPublication): boolean {
  if (a.timedOut || a.signal || !evaluateMonitorPublicationSupported(r)) return false;
  if (r.verifiedTarget.kind === "skill-activation")
    return skillAuditMatches(a, r) && a.errorCode === "skill-run-failed";
  if (r.verifiedTarget.kind === "local-artifact")
    return ["content-mismatch", "missing"].includes(a.errorCode ?? "");
  return Boolean(
    boundMonitorOutcome(a, r) === "unhealthy" &&
      a.provider &&
      r.verifiedTarget.provider &&
      a.version === 2 &&
      digest(a.provider) === digest(r.verifiedTarget.provider) &&
      probeIdentityMatches(a, r) &&
      a.health?.path === "/mikka/api/health" &&
      (r.action !== "deploy_production" ||
        (a.health.aliasOrigin === MIKKA_PRODUCTION_ORIGIN &&
          a.health.aliasBefore === r.verifiedTarget.operationId &&
          a.health.aliasAfter === r.verifiedTarget.operationId)) &&
      (/^health-http-5\d\d$/.test(a.errorCode ?? "") || a.errorCode === "health-invalid"),
  );
}

export function evaluateMonitorPublicationSupported(r: MonitorPublication): boolean {
  const v = r.verifiedTarget;
  if (v.kind === "skill-activation")
    return (
      r.version === 2 &&
      r.action === "activate_skill" &&
      !!v.skill &&
      !v.provider &&
      r.target === "mikka-builtin:run-report" &&
      ["preview", "production"].includes(r.targetEnvironment)
    );
  if (v.kind === "local-artifact")
    return r.action === "deploy_preview" && !v.provider;
  if (!v.provider || r.version !== 2) return false;
  return (
    (r.action === "deploy_production" &&
      v.kind === "production-deployment" &&
      r.targetEnvironment === "production" &&
      v.provider.environment === "production") ||
    (r.action === "deploy_preview" &&
      v.kind === "preview-deployment" &&
      r.targetEnvironment === "preview" &&
      v.provider.environment === "preview")
  );
}

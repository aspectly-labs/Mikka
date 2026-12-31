// Run output formatting and secret redaction helpers shared by RunSupervisor.
import { taskMcpSecretValues, type HandoffReport } from "@mikka/protocol"
import { failureFrom } from "@mikka/protocol/run-failure"
import { stdSerializers } from "pino"

import type { RunChunk } from "../chunks"
import { createRunMasker, type RunMasker } from "../secret-mask"
import type { RunAssignment } from "../server-link"

/** Collects a run's injected secrets and credentials so output and logs stay redacted. */
export function createAssignmentMasker(assignment: RunAssignment): RunMasker | null {
  return createRunMasker([
    ...(assignment.taskSecretNames ?? []).flatMap(name => {
      const value = assignment.taskEnv?.[name]
      return typeof value === "string" ? [{ name, value }] : []
    }),
    ...(assignment.modelCredential ? [{ name: "MODEL_API_KEY", value: assignment.modelCredential.key }] : []),
    ...(assignment.subscriptionLease ? [{ name: "SUBSCRIPTION_ACCESS_TOKEN", value: assignment.subscriptionLease.accessToken }] : []),
    ...(assignment.github?.token ? [{ name: "GITHUB_TOKEN", value: assignment.github.token }] : []),
    ...(assignment.mcp?.token ? [{ name: "MCP_TOKEN", value: assignment.mcp.token }] : []),
    ...taskMcpSecretValues(assignment.mcp?.servers).map(value => ({ name: "MCP_CREDENTIAL", value })),
    ...(assignment.taskSecrets?.grants.map(grant => ({ name: "TASK_SECRET_CAPABILITY", value: grant.capability })) ?? []),
  ])
}

/**
 * Serialize Errors before masking so non-enumerable message/stack/cause
 * fields cannot bypass the same dynamic credential set as run output.
 */
export function redactRunLogError(masker: RunMasker | undefined, error: unknown): unknown {
  // Captured provider exceptions can retain raw SDK causes in memory. Log
  // only their registered identity and bounded cause fields, never messages.
  const failure = failureFrom(error)
  if (failure) return { code: failure.code, ...(failure.detail ? { detail: failure.detail } : {}), causes: failure.causes }
  if (!masker) return error
  const seen = new WeakSet<object>()
  const plain = (value: unknown): unknown => {
    if (!value || typeof value !== "object") return value
    if (seen.has(value)) return "[Circular]"
    seen.add(value)
    // Pino's serialized Errors have a custom prototype; normalize nested
    // errors too so the JSON-value masker sees message, stack and causes.
    const serialized = value instanceof Error ? stdSerializers.err(value) : value
    return Array.isArray(serialized)
      ? serialized.map(plain)
      : Object.fromEntries(Object.entries(serialized).map(([key, item]) => [key, plain(item)]))
  }
  return masker.deep(plain(error))
}

/**
 * The two cards a planning hand-in leaves in the conversation: the spec,
 * and the split that follows it. The split is a proposal — a person
 * approves it before any issue exists (ADR ORV-205).
 */
export function planCardChunks(report: HandoffReport, planning: boolean): RunChunk[] {
  const plan = planning ? report.plan : undefined
  if (!plan) return []
  return [
    {
      type: "data-spec",
      data: {
        specId: plan.specId,
        title: plan.spec.title,
        summary: plan.spec.summary,
        sections: plan.spec.sections,
      },
    },
    {
      type: "data-split",
      data: {
        specId: plan.specId,
        summary: plan.split.summary,
        issues: plan.split.issues.map(issue => ({
          key: issue.key,
          title: issue.title,
          note: issue.goal ?? "",
          criteria: issue.criteria.map(criterion => criterion.body),
          blockedBy: issue.blockedBy,
          ...(issue.parentKey ? { parentKey: issue.parentKey } : {}),
        })),
      },
    },
  ]
}

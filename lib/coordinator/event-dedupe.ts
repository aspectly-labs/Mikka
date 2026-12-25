import { createHash } from 'node:crypto'

/**
 * Canonical multi-entry event deduplication contract (#4075 B06 / #20, ADR 2026-12-06-1325).
 *
 * All five ingress surfaces — Coordinator Events, Task Activity Wakes, GitHub PR / CI Wakes,
 * Automation Schedules, and Subagent / Worker Reports — derive deterministic idempotency keys
 * here so producer and verifier/consumer paths never drift on casing or key format.
 */

type CoordinatorEventDedupeSpec =
  | { kind: 'telegram_message'; threadId: string; messageId: number }
  | { kind: 'user_message'; id: string }
  | { kind: 'peer_message'; id: string }
  | { kind: 'run_finished' | 'run_retried' | 'run_credential_switched' | 'run_quota_paused'; runId: string }
  | { kind: 'issue_done' | 'issue_status'; issueId: string; revision: number }
  | { kind: 'issue_assigned'; taskId: string; botId: string; revision: number }
  | { kind: 'issue_activity'; taskId: string; botId: string; activityKey: string }
  | { kind: 'run_report' | 'run_question' | 'run_blocked'; runId: string; requestKey: string }
  | { kind: 'daily_briefing'; userId: string; localDate: string; briefingKind: 'first' | 'daily' }
  | { kind: 'artifact_submitted'; artifactId: string; version: number }

export function coordinatorEventDedupeKey(spec: CoordinatorEventDedupeSpec): string {
  switch (spec.kind) {
    case 'telegram_message':
      return `telegram:${spec.threadId}:${spec.messageId}`
    case 'user_message':
      return `user_message:${spec.id}`
    case 'peer_message':
      return `peer_message:${spec.id}`
    case 'run_finished':
    case 'run_retried':
    case 'run_credential_switched':
    case 'run_quota_paused':
      return `${spec.kind}:${spec.runId}`
    case 'issue_done':
    case 'issue_status':
      return `${spec.kind}:${spec.issueId}:${spec.revision}`
    case 'issue_assigned':
      return `issue_assigned:${spec.taskId}:${spec.botId}:${spec.revision}`
    case 'issue_activity':
      return `issue_activity:${spec.taskId}:${spec.botId}:${spec.activityKey}`
    case 'run_report':
    case 'run_question':
    case 'run_blocked':
      return `${spec.kind}:${spec.runId}:${spec.requestKey}`
    case 'daily_briefing':
      return `daily_briefing:${spec.userId}:${spec.localDate}:${spec.briefingKind}`
    case 'artifact_submitted':
      return `artifact_submitted:${spec.artifactId}:${spec.version}`
  }
}

/** Shared by GitHub CI suite producer (`lib/github/ci-suite-wake.ts`) and transport verifier (`lib/coordinator/ci-suite-transport.ts`). */
export function ciSuiteDedupeKey(input: {
  runId: string
  repository: string
  headSha: string
  suiteId: number
  conclusion: string
}): string {
  return `github_ci_suite:${input.runId}:${input.repository.toLowerCase()}:${input.headSha.toLowerCase()}:${input.suiteId}:${input.conclusion}`
}

/** Shared by GitHub workflow result persistence (`lib/github/workflow-result-store.ts`). */
export function workflowResultDedupeKey(input: {
  runId: string
  installationId: number | string
  repositoryId: number | string
  workflowId: number | string
  workflowRunId: number | string
  attempt: number | string
  headSha: string
}): string {
  return [
    'github-workflow',
    input.runId,
    input.installationId,
    input.repositoryId,
    input.workflowId,
    input.workflowRunId,
    input.attempt,
    input.headSha,
  ].join(':')
}

/** Deterministic UUIDv8 request ID for GitHub PR thread wake redelivery (`lib/github/pull-request-wake.ts`). */
export function pullRequestWakeRequestId(input: {
  deliveryKey: string
  preference: string
  pullUrl: string
  workspaceId: string
  userId: string
}): string {
  const hex = createHash('sha256')
    .update(JSON.stringify([input.deliveryKey, input.preference, input.pullUrl, input.workspaceId, input.userId]))
    .digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** Automation schedule occurrence result event key (`lib/schedules/store.ts`). */
export function scheduleResultDedupeKey(occurrenceId: string): string {
  return `schedule_result:${occurrenceId}`
}

/** Automation schedule due wake event key (`lib/schedules/store.ts`). */
export function scheduleDueDedupeKey(occurrenceId: string, attempts: number): string {
  return `schedule_due:${occurrenceId}:${attempts}`
}

/** Cloud web subagent report event key (`workflows/subagent/steps.ts`). */
export function subagentReportDedupeKey(subagentId: string, state: string): string {
  return `subagent:${subagentId}:${state}`
}

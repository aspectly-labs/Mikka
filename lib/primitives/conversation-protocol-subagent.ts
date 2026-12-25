import {
  computeDurationMs,
  EPOCH_ISO,
  isValidConversationRawId,
  normalizeIsoTimestamp,
  normalizeSubagentStatus,
  resolveParentThreadId,
  subagentConversationId,
  toTimestampMs,
  type MikkaConversationId,
  type TimestampInput,
} from './conversation-protocol-ids'
import type { MikkaSubagentSummaryItem } from './conversation-protocol-items'
import type { MikkaSubagentConversationShell } from './conversation-protocol-shells'

export interface SubagentFactsInput {
  readonly profile?: { readonly name: string; readonly icon: string; readonly color: string } | null
  readonly model?: string | null
  readonly brief?: string | null
}

export interface SubagentShellInput {
  readonly id: string
  readonly latestRunId?: string | null
  readonly issueId?: string | null
  readonly parentThreadId?: MikkaConversationId | null
  readonly parentRunId?: string | null
  readonly botId?: string | null
  readonly title?: string | null
  readonly name?: string | null
  readonly harness?: string | null
  readonly model?: string | null
  readonly agentRole?: string | null
  readonly brief?: string | null
  readonly summary?: string | null
  readonly lastReply?: string | null
  readonly status?: string | null
  readonly outcome?: string | null
  readonly stopReason?: string | null
  readonly createdAt?: TimestampInput
  readonly startedAt?: TimestampInput
  readonly updatedAt?: TimestampInput
  readonly finishedAt?: TimestampInput
  readonly durationMs?: number | null
  readonly profile?: { readonly name?: string; readonly icon: string; readonly color: string } | null
  readonly subagent?: SubagentFactsInput | null
}

function resolveSubagentProfile(
  input: SubagentShellInput,
): { readonly name: string; readonly icon: string; readonly color: string } | null {
  if (input.subagent?.profile) {
    return {
      name: input.subagent.profile.name,
      icon: input.subagent.profile.icon,
      color: input.subagent.profile.color,
    }
  }
  if (input.profile) {
    return {
      name: input.profile.name?.trim() || input.name?.trim() || input.title?.trim() || 'Subagent',
      icon: input.profile.icon,
      color: input.profile.color,
    }
  }
  return null
}

function resolveSubagentName(input: SubagentShellInput): string {
  return (
    input.subagent?.profile?.name?.trim() ||
    input.profile?.name?.trim() ||
    input.name?.trim() ||
    input.title?.trim() ||
    input.harness?.trim() ||
    'Subagent'
  )
}

export function normalizeSubagentShell(input: SubagentShellInput): MikkaSubagentConversationShell {
  const id = subagentConversationId(input.id)
  const latestRunId =
    input.latestRunId && isValidConversationRawId(input.latestRunId) ? input.latestRunId : input.id
  const createdAt = normalizeIsoTimestamp(input.createdAt ?? input.startedAt)
  const finishedAt = normalizeIsoTimestamp(input.finishedAt)
  const updatedAt =
    finishedAt ?? normalizeIsoTimestamp(input.updatedAt) ?? createdAt ?? EPOCH_ISO
  const status = normalizeSubagentStatus({
    status: input.status,
    outcome: input.outcome,
    stopReason: input.stopReason,
    finishedAt,
  })
  const profile = resolveSubagentProfile(input)
  const brief = input.subagent?.brief?.trim() || input.brief?.trim() || null
  const model = input.subagent?.model?.trim() || input.model?.trim() || null
  const title = input.title?.trim() || resolveSubagentName(input)

  return {
    kind: 'subagent',
    id,
    rawId: input.id,
    latestRunId,
    title,
    status,
    readOnly: true,
    canReply: false,
    canRetry: false,
    createdAt,
    updatedAt,
    finishedAt,
    issueId: input.issueId ?? null,
    parentThreadId: resolveParentThreadId(input),
    preview: input.summary?.trim() || input.lastReply?.trim() || brief,
    harness: input.harness ?? null,
    model,
    agentRole: input.agentRole ?? null,
    brief,
    profile,
  }
}

export function normalizeSubagentSummaryItem(
  input: SubagentShellInput,
): MikkaSubagentSummaryItem {
  const subagentId = subagentConversationId(input.id)
  const latestRunId =
    input.latestRunId && isValidConversationRawId(input.latestRunId) ? input.latestRunId : input.id
  const startedAt = normalizeIsoTimestamp(input.startedAt ?? input.createdAt) ?? EPOCH_ISO
  const finishedAt = normalizeIsoTimestamp(input.finishedAt)
  const startedAtMs = toTimestampMs(startedAt)
  const completedAtMs = toTimestampMs(finishedAt)
  const explicitDuration =
    typeof input.durationMs === 'number' &&
    Number.isFinite(input.durationMs) &&
    input.durationMs >= 0
      ? Math.round(input.durationMs)
      : null
  const durationMs = explicitDuration ?? computeDurationMs(startedAt, finishedAt)
  const status = normalizeSubagentStatus({
    status: input.status,
    outcome: input.outcome,
    stopReason: input.stopReason,
    finishedAt,
  })
  const profile = resolveSubagentProfile(input)

  return {
    type: 'subagent_summary',
    id: `subagent:${input.id}`,
    subagentId,
    rawRunId: input.id,
    latestRunId,
    parentThreadId: resolveParentThreadId(input),
    name: resolveSubagentName(input),
    status,
    readOnly: true,
    canReply: false,
    harness: input.harness ?? null,
    model: input.subagent?.model?.trim() || input.model?.trim() || null,
    agentRole: input.agentRole ?? null,
    brief: input.subagent?.brief?.trim() || input.brief?.trim() || null,
    summary: input.summary?.trim() || input.lastReply?.trim() || null,
    profile: profile ? { icon: profile.icon, color: profile.color } : null,
    createdAt: startedAt,
    startedAt,
    finishedAt,
    startedAtMs,
    completedAtMs,
    durationMs,
  }
}

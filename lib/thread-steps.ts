import 'server-only'
import { pool } from '@/lib/db'
import { readRunChain } from '@/lib/run-chain'
import { runOutsideToken } from '@/lib/tokens/scope'
import { credentialMasker, maskDeep } from '@/lib/secrets/mask'
import { commandResult } from '@/lib/issue-run-conversation'
import { effectiveRequestWorkspace, type RequestWorkspaceUser } from '@/lib/request-workspace'
import { splitRunScoped } from '@/lib/conversation/ids'
import { uniqueThreadBinding } from '@/lib/tenant-data/thread-bindings'
import {
  hasLinkedLegacyStep, readBoundBareStepCandidates, readLegacyStepCandidates, readMixedStepHistory, readScopedStepCandidate, type StepOutputOwner,
} from '@/lib/tenant-data/thread-step-output'

// #2937: full tool-call output, read in segments by the call's `outputRef`.
// History projects each call as a run-scoped id; old clients also have bare refs.

type ApiUser = RequestWorkspaceUser
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The run ids of the caller's own chain, or null when the run isn't theirs/in-scope. */
async function chainRunIds(user: ApiUser, runId: string): Promise<string[] | null> {
  if (!UUID.test(runId)) return null
  const { rows: [run] } = await pool.query(`SELECT "userId" FROM agent_runs WHERE id=$1`, [runId])
  if (!run || run.userId !== user.id) return null
  if (await runOutsideToken(user, runId)) return null
  const chain = await readRunChain(pool, user.id, runId)
  if (!chain) return null
  return chain.attempts.map(attempt => String(attempt.runId))
}

const OUTPUT_READ_MAX = 200_000

/** The stored call id of a step's `outputRef`: chain chunks prefix it `runId:`; stored ids are bare. */
function storedCallId(outputRef: string) { return outputRef.includes(':') ? outputRef.slice(outputRef.indexOf(':') + 1) : outputRef }

async function readLegacyOutputBinding(owner: StepOutputOwner, runId: string, expectedThreadId: string | null) {
  const mixed = await readMixedStepHistory(pool, owner, runId, expectedThreadId)
  if (mixed.kind === 'bound') return mixed
  if (mixed.kind === 'denied') return
  if (mixed.kind === 'limit' && expectedThreadId !== null) throw new Error('mixedToolOutputHistoryLimit')
  // An unknown anchor still has only the pre-existing legacy authority.
  const chain = await readRunChain(pool, owner.ownerId, runId)
  if (!chain) return
  const runIds = chain.attempts.map(attempt => attempt.runId)
  const binding = await uniqueThreadBinding(pool, owner, runIds, runId)
  if (!binding || (expectedThreadId !== null && binding.id !== expectedThreadId)) return
  return { runIds, threadId: typeof binding.id === 'string' ? binding.id : null }
}

async function bareStepChunk(owner: StepOutputOwner, runId: string, callId: string) {
  const rows = await readBoundBareStepCandidates(pool, owner, runId, callId)
  const [source] = rows
  if (!source) return
  const durable = rows.filter(row => row.runId !== null)
  const anchored = durable.find(row => row.runId === runId)
  if (anchored) return anchored
  if (durable.length > 1) return
  if (source.threadId !== null && !await hasLinkedLegacyStep(pool, owner, source.threadId, source.issueId, callId)) return durable[0]

  const history = await readLegacyOutputBinding(owner, runId, source.threadId)
  if (!history) return
  const legacy = await readLegacyStepCandidates(pool, owner, {
    ...history, anchorId: runId, callId, unboundOnly: source.threadId !== null,
  })
  const legacyAnchor = legacy.find(row => row.runId === runId)
  if (legacyAnchor) return legacyAnchor
  return legacy.length + durable.length === 1 ? durable[0] ?? legacy[0] : undefined
}

async function scopedStepChunk(owner: StepOutputOwner, runId: string, step: NonNullable<ReturnType<typeof splitRunScoped>>) {
  const targetId = step.runId.toLowerCase()
  const scope = await readScopedStepCandidate(pool, owner, runId, targetId, step.local)
  if (!scope) return
  if (!scope.legacy) return scope.callId === null ? undefined : scope
  const history = await readLegacyOutputBinding(owner, runId, scope.threadId)
  if (!history?.runIds.includes(targetId)) return
  return (await readLegacyStepCandidates(pool, owner, {
    runIds: [targetId], anchorId: targetId, callId: step.local, threadId: history.threadId,
  }))[0]
}

export async function readStepOutput(user: ApiUser, runId: string, stepId: string, segment: { offset?: number; limit?: number }) {
  if (!UUID.test(runId)) return null
  const workspaceId = await effectiveRequestWorkspace(user)
  if (!workspaceId) return null
  const owner = { ownerId: user.id, workspaceId }
  const anchor = runId.toLowerCase()
  const step = splitRunScoped(stepId)
  const row = step
    ? await scopedStepChunk(owner, anchor, step)
    : await bareStepChunk(owner, anchor, stepId)
  const offset = Math.max(0, segment.offset ?? 0), limit = Math.min(Math.max(1, segment.limit ?? OUTPUT_READ_MAX), OUTPUT_READ_MAX)
  if (!row) return null
  if (row.type === 'tool-input-available') {
    return { toolCallId: row.callId, toolName: row.toolName ?? null, status: 'running' as const, output: '', hasMore: false }
  }
  const raw = row.output ?? row.errorText
  const masked = maskDeep(raw, credentialMasker)
  const output = typeof masked === 'string' ? masked : JSON.stringify(masked)
  const result = commandResult(row.output ?? row.errorText)
  const failed = row.type === 'tool-output-error' || (result?.exitCode !== null && result?.exitCode !== undefined && result.exitCode !== 0)
  return {
    toolCallId: row.callId, toolName: row.toolName ?? null,
    status: failed ? 'failed' as const : 'ok' as const,
    output: output.slice(offset, offset + limit), offset, totalLength: output.length,
    hasMore: offset + limit < output.length,
  }
}

/** #2937 cancel-one-call: the run's harness must support per-call cancel; none do today. */
export async function cancelStepCall(user: ApiUser, runId: string, stepId: string): Promise<'notFound' | 'unsupported' | 'notRunning'> {
  const runIds = await chainRunIds(user, runId)
  if (!runIds) return 'notFound'
  const { rows: [step] } = await pool.query(
    `SELECT chunk->>'type' AS type FROM run_chunks WHERE "runId" = ANY($1::uuid[]) AND chunk->>'toolCallId'=$2
     ORDER BY seq DESC LIMIT 1`, [runIds, storedCallId(stepId)])
  if (!step) return 'notFound'
  if (step.type !== 'tool-input-available') return 'notRunning'
  return 'unsupported'
}

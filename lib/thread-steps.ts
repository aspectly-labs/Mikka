import 'server-only'
import { pool } from '@/lib/db'
import { readRunChain } from '@/lib/run-chain'
import { runOutsideToken } from '@/lib/tokens/scope'
import { credentialMasker, maskDeep } from '@/lib/secrets/mask'
import { commandResult } from '@/lib/issue-run-conversation'
import { effectiveRequestWorkspace, type RequestWorkspaceUser } from '@/lib/request-workspace'
import { splitRunScoped } from '@/lib/conversation/ids'
import { ORIGIN, PARENT } from '@/lib/threads/history-sql'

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

type StepChunk = {
  callId: string | null
  type: string | null
  output: unknown
  errorText: string | null
  toolName: string | null
}
const STEP_COLUMNS = `c.chunk->>'toolCallId' AS "callId", c.chunk->>'type' AS type,
  c.chunk->'output' AS output, c.chunk->>'errorText' AS "errorText", c.chunk->>'toolName' AS "toolName"`
const STEP_ORDER = `CASE c.chunk->>'type' WHEN 'tool-output-available' THEN 0 WHEN 'tool-output-error' THEN 1 ELSE 2 END`

async function stepChunk(runIds: readonly string[], callId: string) {
  if (!runIds.length) return
  return (await pool.query<StepChunk>(
    `SELECT ${STEP_COLUMNS} FROM run_chunks c WHERE c."runId" = ANY($1::uuid[]) AND c.chunk->>'toolCallId' = $2
     ORDER BY ${STEP_ORDER} LIMIT 1`, [runIds, callId])).rows[0]
}

// A bare id names a call, not an attempt. Keep at most one chunk per run so
// input and output for that call don't count as separate attempts.
type BareStepChunk = StepChunk & { runId: string | null }
const STEP_PER_RUN = `SELECT DISTINCT ON (c."runId") c."runId", ${STEP_COLUMNS}`
const PER_RUN_ORDER = `ORDER BY c."runId", ${STEP_ORDER}, c.seq DESC`

async function canHaveLegacyStep(threadId: string, ownerId: string, workspaceId: string, issueId: string | null, callId: string) {
  // Only a direct bound/unbound boundary plus a matching unbound chunk in
  // that Task scope warrants walking the old chain. The walk then proves
  // actual membership; an unrelated unbound run alone isn't a bridge.
  const { rows: [row] } = await pool.query<{ hasCandidate: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM agent_runs m JOIN agent_runs u ON u.thread_id IS NULL
         AND (${PARENT('m', 'u', ORIGIN('m'))} OR ${PARENT('u', 'm', ORIGIN('u'))})
       WHERE m.thread_id=$1 AND m."userId"=$2 AND m."workspaceId"=$3 AND m."issueId" IS NOT DISTINCT FROM $4::uuid
     ) AND EXISTS (
       SELECT 1 FROM agent_runs u JOIN run_chunks c ON c."runId"=u.id
       WHERE u.thread_id IS NULL AND u."userId"=$2 AND u."workspaceId"=$3 AND u."issueId" IS NOT DISTINCT FROM $4::uuid
         AND c.chunk->>'toolCallId'=$5
     ) AS "hasCandidate"`, [threadId, ownerId, workspaceId, issueId, callId])
  return row?.hasCandidate === true
}

async function bareStepChunk(user: ApiUser, runId: string, callId: string) {
  const workspaceId = await effectiveRequestWorkspace(user)
  if (!workspaceId) return
  const { rows } = await pool.query<BareStepChunk & { threadId: string | null; issueId: string | null }>(
    `SELECT t.id AS "threadId", source."issueId", matches.*
     FROM agent_runs source
     LEFT JOIN threads t ON t.id=source.thread_id AND t.owner_id=$2 AND t.workspace_id=$3
     LEFT JOIN LATERAL (
       SELECT hits.* FROM (
         ${STEP_PER_RUN}
         FROM agent_runs m JOIN run_chunks c ON c."runId"=m.id
         WHERE m.thread_id=t.id AND m."userId"=$2 AND m."workspaceId"=$3 AND c.chunk->>'toolCallId'=$4
         ${PER_RUN_ORDER}
       ) hits ORDER BY (hits."runId"=source.id) DESC, hits."runId" LIMIT 2
     ) matches ON true
     WHERE source.id=$1 AND source."userId"=$2 AND source."workspaceId"=$3
       AND (source.thread_id IS NULL OR t.id IS NOT NULL)`, [runId, user.id, workspaceId, callId])
  const [source] = rows
  if (!source) return
  const durable = rows.filter(row => row.runId !== null)
  const anchored = durable.find(row => row.runId === runId)
  if (anchored) return anchored
  if (durable.length > 1) return
  if (source.threadId !== null && !await canHaveLegacyStep(source.threadId, user.id, workspaceId, source.issueId, callId)) return durable[0]

  const chain = await readRunChain(pool, user.id, runId)
  if (!chain || (source.threadId !== null && chain.threadId !== source.threadId)) return
  const { rows: legacy } = await pool.query<BareStepChunk>(
    `SELECT hits.* FROM (
       ${STEP_PER_RUN}
       FROM run_chunks c JOIN agent_runs r ON r.id=c."runId"
       WHERE c."runId"=ANY($1::uuid[]) AND c.chunk->>'toolCallId'=$2 AND r."userId"=$3 AND r."workspaceId"=$4
         AND (NOT $5::boolean OR r.thread_id IS NULL)
       ${PER_RUN_ORDER}
     ) hits ORDER BY (hits."runId"=$6::uuid) DESC, hits."runId" LIMIT 2`,
    [chain.attempts.map(attempt => attempt.runId), callId, user.id, workspaceId, source.threadId !== null, runId])
  const legacyAnchor = legacy.find(row => row.runId === runId)
  if (legacyAnchor) return legacyAnchor
  return legacy.length + durable.length === 1 ? durable[0] ?? legacy[0] : undefined
}

async function scopedStepChunk(user: ApiUser, runId: string, step: NonNullable<ReturnType<typeof splitRunScoped>>) {
  const workspaceId = await effectiveRequestWorkspace(user)
  if (!workspaceId) return
  const targetId = step.runId.toLowerCase()
  // Read the exact retained chunk together with its ownership. A miss within a
  // bound Thread is authoritative; only an unbound endpoint needs the old chain.
  const { rows: [scope] } = await pool.query<StepChunk & { threadId: string | null; legacy: boolean }>(
    `SELECT t.id AS "threadId", (source.thread_id IS NULL OR target.thread_id IS NULL) AS legacy, retained.*
     FROM agent_runs source
     JOIN agent_runs target ON target.id=$2 AND target."userId"=$3 AND target."workspaceId"=$4
     LEFT JOIN threads t ON t.id=coalesce(source.thread_id,target.thread_id) AND t.owner_id=$3 AND t.workspace_id=$4
     LEFT JOIN LATERAL (
       SELECT ${STEP_COLUMNS} FROM run_chunks c
       WHERE source.thread_id=target.thread_id AND c."runId"=target.id AND c.chunk->>'toolCallId'=$5
       ORDER BY ${STEP_ORDER}, c.seq DESC LIMIT 1
     ) retained ON true
     WHERE source.id=$1 AND source."userId"=$3 AND source."workspaceId"=$4
       AND (source.thread_id IS NULL OR target.thread_id IS NULL OR source.thread_id=target.thread_id)
       AND (t.id IS NOT NULL OR (source.thread_id IS NULL AND target.thread_id IS NULL))`,
    [runId, targetId, user.id, workspaceId, step.local])
  if (!scope) return
  if (!scope.legacy) return scope.callId === null ? undefined : scope

  const chain = await readRunChain(pool, user.id, runId)
  if (!chain?.attempts.some(attempt => attempt.runId === targetId)) return
  if (scope.threadId !== null && chain.threadId !== scope.threadId) return
  return stepChunk([targetId], step.local)
}

export async function readStepOutput(user: ApiUser, runId: string, stepId: string, segment: { offset?: number; limit?: number }) {
  if (!UUID.test(runId)) return null
  const anchor = runId.toLowerCase()
  const step = splitRunScoped(stepId)
  const row = step
    ? await scopedStepChunk(user, anchor, step)
    : await bareStepChunk(user, anchor, stepId)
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

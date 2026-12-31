import 'server-only'
import { pool } from '@/lib/db'
import { readThreadRunIds } from '@/lib/threads/read'
import { splitRunScoped } from '@/lib/conversation/ids'
import { runOutsideToken } from '@/lib/tokens/scope'
import { credentialMasker, maskDeep } from '@/lib/secrets/mask'
import { commandResult } from '@/lib/issue-run-conversation'
import type { RequestWorkspaceUser } from '@/lib/request-workspace'

const OUTPUT_READ_MAX = 200_000

type StepQuery = Pick<typeof pool, 'query'>
type StepDeps = {
  db: StepQuery
  readThreadRunIds: typeof readThreadRunIds
  runOutsideToken: typeof runOutsideToken
}
const defaultStepDeps: StepDeps = { db: pool, readThreadRunIds, runOutsideToken }

/** chainChunks scopes calls to an attempt. Old unscoped IDs can themselves contain colons. */
async function stepReference(user: RequestWorkspaceUser, runId: string, stepId: string, deps: StepDeps) {
  const anchor = runId.toLowerCase()
  const thread = await deps.readThreadRunIds(deps.db as typeof pool, user.id, anchor)
  if (!thread || await deps.runOutsideToken(user, anchor)) return null
  const scoped = splitRunScoped(stepId)
  if (scoped) return thread.runIds.includes(scoped.runId.toLowerCase()) ? [scoped.runId, scoped.local] : null

  // Prefer the original attempt. A bare reference elsewhere must identify exactly one attempt.
  const { rows: [match, other] } = await deps.db.query<{ runId: string }>(
    `SELECT "runId" FROM run_chunks WHERE "runId"=ANY($1::uuid[]) AND chunk->>'toolCallId'=$2
     GROUP BY "runId" ORDER BY ("runId"=$3) DESC LIMIT 2`, [thread.runIds, stepId, anchor])
  if (!match || (other && match.runId !== anchor)) return null
  return [match.runId, stepId]
}

export async function readStepOutput(
  user: RequestWorkspaceUser,
  runId: string,
  stepId: string,
  segment: { offset?: number; limit?: number },
  deps: StepDeps = defaultStepDeps,
) {
  const reference = await stepReference(user, runId, stepId, deps)
  if (!reference) return null
  const offset = Math.max(0, segment.offset ?? 0), limit = Math.min(Math.max(1, segment.limit ?? OUTPUT_READ_MAX), OUTPUT_READ_MAX)
  const { rows: [row] } = await deps.db.query(
    `SELECT chunk->>'toolCallId' AS "callId", chunk->>'type' AS type, chunk->'output' AS output, chunk->>'errorText' AS "errorText",
       chunk->>'toolName' AS "toolName", (chunk->'preliminary' = 'true'::jsonb) AS preliminary
     FROM run_chunks WHERE "runId"=$1 AND chunk->>'toolCallId' = $2
       AND chunk->>'type' IN ('tool-input-available','tool-output-available','tool-output-error')
     ORDER BY seq DESC LIMIT 1`,
    reference)
  if (!row) return null
  if (row.type === 'tool-input-available') {
    return { toolCallId: row.callId, toolName: row.toolName ?? null, status: 'running' as const, output: '', hasMore: false }
  }
  const raw = row.output ?? row.errorText
  const masked = maskDeep(raw, credentialMasker)
  const output = typeof masked === 'string' ? masked : JSON.stringify(masked)
  if (row.type === 'tool-output-available' && row.preliminary === true) {
    return {
      toolCallId: row.callId, toolName: row.toolName ?? null, status: 'running' as const,
      output: output.slice(offset, offset + limit), offset, totalLength: output.length,
      hasMore: offset + limit < output.length,
    }
  }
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
export async function cancelStepCall(
  user: RequestWorkspaceUser,
  runId: string,
  stepId: string,
  deps: StepDeps = defaultStepDeps,
): Promise<'notFound' | 'unsupported' | 'notRunning'> {
  const reference = await stepReference(user, runId, stepId, deps)
  if (!reference) return 'notFound'
  const { rows: [step] } = await deps.db.query(
    `SELECT chunk->>'type' AS type, (chunk->'preliminary' = 'true'::jsonb) AS preliminary FROM run_chunks
     WHERE "runId"=$1 AND chunk->>'toolCallId'=$2 ORDER BY seq DESC LIMIT 1`, reference)
  if (!step) return 'notFound'
  if (step.type !== 'tool-input-available' && !(step.type === 'tool-output-available' && step.preliminary === true)) return 'notRunning'
  return 'unsupported'
}

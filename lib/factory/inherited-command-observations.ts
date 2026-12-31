import type { PoolClient } from 'pg'
import { redactArtifact } from './evidence'
import type { CompletedQuestionExecution } from './resumed-command-observations'

type Query = Pick<PoolClient, 'query'>
type CommandSource = {
  sourceRunId: string
  sourceSessionId: string
  sourceStatus: 'failed' | 'stopped'
  sourceStopReason: string | null
  recoveryEventId: string
  questionId: string
  answerId: string
  requestEpoch: string
  candidateSha: string
}
type InheritedCommandObservation = CommandSource & {
  inherited: true
  inputChunkId: string
  outputChunkId: string
  seq: number
  toolName: string
  inputObservedAt: string
  observedAt: string
  outputType: string
  input: unknown
  output: unknown
}
const empty = () => ({ records: [] as InheritedCommandObservation[], omitted: false })

/** The direct predecessor is part of the same receipt-bound execution.
 * Keep its original status and observations; no read synthesizes a pass or
 * follows recursive, repair or same-SID-only ancestry. */
export async function inheritedCommandObservations(tx: Query, completed: CompletedQuestionExecution) {
  if (!completed) return empty()
  const { edge, bound, row, candidate } = completed
  return readCommandObservations(tx, {
    sourceRunId: edge.sourceRunId, sourceSessionId: candidate.producerExecution.sessionId,
    sourceStatus: row.sourceStatus, sourceStopReason: row.sourceStopReason,
    recoveryEventId: edge.recoveryEventId,
    questionId: edge.questionId, answerId: edge.answerId, requestEpoch: bound.sourceEventId, candidateSha: candidate.executionSha,
  }, row.sourceStartedAt, row.sourceFinishedAt)
}

async function readCommandObservations(
  tx: Query, source: CommandSource, startedAt: Date | string, finishedAt: Date | string,
) {
  // These times identify the earlier execution segment, not this independent check.
  const { rows: chunks } = await tx.query(`SELECT i.id AS "inputChunkId",o.id AS "outputChunkId",i.seq,i.chunk->>'toolName' AS "toolName",
      i."createdAt" AS "inputObservedAt",o."createdAt" AS "observedAt",
      left((i.chunk->'input')::text,4000) AS "inputJson",length((i.chunk->'input')::text)>4000 AS "inputTruncated",
      o.chunk->>'type' AS "outputType",left(coalesce((o.chunk->'output')::text,to_jsonb(o.chunk->>'errorText')::text),6000) AS "outputJson",
      length(coalesce((o.chunk->'output')::text,to_jsonb(o.chunk->>'errorText')::text))>6000 AS "outputTruncated"
    FROM run_chunks i LEFT JOIN run_chunks o ON o."runId"=i."runId" AND o.seq>i.seq AND o.chunk->>'toolCallId'=i.chunk->>'toolCallId'
      AND o.chunk->>'type' IN ('tool-output-available','tool-output-error')
      AND coalesce(o.chunk->'preliminary', 'false'::jsonb) <> 'true'::jsonb
      AND o."createdAt">=i."createdAt" AND o."createdAt"<=$3
    WHERE i."runId"=$1 AND i.chunk->>'type'='tool-input-available'
      AND lower(i.chunk->>'toolName') IN ('bash','shell','mcp__mikka__verify_command')
      AND i."createdAt">=$2 AND i."createdAt"<=$3
    ORDER BY i.seq DESC,o.seq DESC LIMIT 33`, [source.sourceRunId, startedAt, finishedAt])
  // No partial or oversized historical set can look like complete evidence.
  if (chunks.length > 32 || chunks.some(chunk => !chunk.outputChunkId || chunk.inputTruncated || chunk.outputTruncated) ||
    new Set(chunks.map(chunk => chunk.inputChunkId)).size !== chunks.length) return { records: [], omitted: true }
  const records: InheritedCommandObservation[] = chunks.reverse().map(chunk => ({
    inherited: true,
    ...source,
    inputChunkId: chunk.inputChunkId, outputChunkId: chunk.outputChunkId, seq: chunk.seq, toolName: chunk.toolName,
    inputObservedAt: new Date(chunk.inputObservedAt).toISOString(), observedAt: new Date(chunk.observedAt).toISOString(),
    outputType: chunk.outputType, input: redactArtifact(JSON.parse(chunk.inputJson ?? 'null')), output: redactArtifact(JSON.parse(chunk.outputJson ?? 'null')),
  }))
  return JSON.stringify(records).length <= 12_000 ? { records, omitted: false } : { records: [], omitted: true }
}

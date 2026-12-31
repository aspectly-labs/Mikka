import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PoolClient } from 'pg'
import { inheritedCommandObservations } from './inherited-command-observations'
import { questionExecutionObservations } from './question-execution-observations'
import { executionObservations } from '../tenant-data/factory-observations'
import { contextCharsStatement } from '../tenant-data/context-usage'

const RUN_ID = '10000000-0000-4000-8000-000000000001'
const CONTINUATION_ID = '10000000-0000-4000-8000-000000000002'
const TASK_ID = '10000000-0000-4000-8000-000000000003'
const CANDIDATE_ID = '10000000-0000-4000-8000-000000000004'
const PRELIMINARY_FILTER = /coalesce\((?:o\.)?chunk->'preliminary', 'false'::jsonb\) <> 'true'::jsonb/

test('executionObservations and contextCharsStatement exclude preliminary tool-output-available rows in SQL', () => {
  const [execSql] = executionObservations(
    { id: TASK_ID, userId: 'owner-1', issueId: 'issue-1' },
    CANDIDATE_ID,
    { runId: RUN_ID, sessionId: 'sess-1' },
  )
  assert.match(execSql, PRELIMINARY_FILTER)

  const [ctxSql] = contextCharsStatement([RUN_ID], RUN_ID, RUN_ID)
  assert.match(ctxSql, PRELIMINARY_FILTER)
})

test('questionExecutionObservations and inheritedCommandObservations filter preliminary rows on run_chunks queries', async () => {
  const queries: string[] = []
  const now = new Date('2026-12-30T00:00:00.000Z')
  const tx = {
    query: async (sqlText: string) => {
      queries.push(sqlText)
      if (sqlText.includes('AS "toolRecords"')) {
        return {
          rows: [{
            count: 4, first: 1, last: 4, currentLast: 4, outsideWindow: 0,
            toolRecords: 2, oversizedTypes: 0, unknownTypes: [], boundaryErrors: 0,
            start: { id: 's1', seq: 1, type: 'start', at: now },
            finish: { id: 'f1', seq: 3, at: now },
            terminal: { id: 't1', seq: 4, type: 'data-run-state', state: 'succeeded', stopReason: 'submitted', at: now, messageDepth: 0 },
          }],
        }
      }
      if (sqlText.includes('AS "callId"')) {
        return {
          rows: [
            { id: 'c1', seq: 1, type: 'tool-input-available', callId: 'tc-1', toolName: 'bash', at: now },
            { id: 'c2', seq: 2, type: 'tool-output-available', callId: 'tc-1', toolName: 'bash', at: now },
          ],
        }
      }
      if (sqlText.includes('FROM factory_questions q')) {
        return { rows: [{ kind: 'clarify', question: 'ok?', createdAt: now, answeredAt: now, answerSource: 'owner', answerFingerprint: 'fp', answerText: 'yes' }] }
      }
      if (sqlText.includes('FROM run_chunks i LEFT JOIN run_chunks o')) {
        return {
          rows: [{
            inputChunkId: 'i1', outputChunkId: 'o1', seq: 1, toolName: 'bash',
            inputObservedAt: now, observedAt: now,
            inputJson: JSON.stringify({ command: 'pnpm test' }), inputTruncated: false,
            outputType: 'tool-output-available', outputJson: JSON.stringify({ exitCode: 0, output: 'ok' }), outputTruncated: false,
          }],
        }
      }
      return { rows: [] }
    },
  } as unknown as PoolClient

  const completed = {
    task: { id: TASK_ID, userId: 'owner-1', issueId: 'issue-1' },
    candidate: { id: CANDIDATE_ID, executionSha: 'a'.repeat(40), producerExecution: { sessionId: 'sess-1' } },
    edge: { sourceRunId: RUN_ID, continuationRunId: CONTINUATION_ID, questionId: 'q1', answerId: 'a1', recoveryEventId: null },
    bound: { sourceEventId: 'e1' },
    row: {
      sourceStartedAt: now, sourceFinishedAt: now, sourceStatus: 'succeeded', sourceStopReason: 'submitted',
      producerStartedAt: now, producerFinishedAt: now,
    },
  } as unknown as Parameters<typeof questionExecutionObservations>[1]

  const obs = await questionExecutionObservations(tx, completed)
  assert.equal((obs.data as { producerToolActivity?: { enumerationComplete?: boolean } })?.producerToolActivity?.enumerationComplete, true)
  const inherited = await inheritedCommandObservations(tx, completed)
  assert.equal(inherited.omitted, false)
  assert.equal(inherited.records.length, 1)

  const summaryQueries = queries.filter((q) => q.includes('AS "toolRecords"'))
  const toolQueries = queries.filter((q) => q.includes('AS "callId"'))
  const inheritedQueries = queries.filter((q) => q.includes('FROM run_chunks i LEFT JOIN run_chunks o'))
  assert.ok(summaryQueries.length >= 2)
  assert.ok(toolQueries.length >= 2)
  assert.equal(inheritedQueries.length, 1)
  for (const sqlText of [...summaryQueries, ...toolQueries, ...inheritedQueries]) {
    assert.match(sqlText, PRELIMINARY_FILTER)
  }
})

test('readStepOutput and cancelStepCall treat preliminary tool-output-available rows as running while exposing live output', async () => {
  const executedSql: string[] = []
  let latestRow: Record<string, unknown> = {
    callId: 'tc-live',
    type: 'tool-output-available',
    output: 'line 1\nline 2\n',
    errorText: null,
    toolName: 'bash',
    preliminary: true,
  }

  const { readStepOutput, cancelStepCall } = await import('../thread-steps')
  const deps = {
    db: {
      query: async (sqlText: string) => {
        executedSql.push(sqlText)
        return { rows: [latestRow] }
      },
    } as Parameters<typeof readStepOutput>[4] extends infer D ? D extends { db: infer Q } ? Q : never : never,
    readThreadRunIds: async () => ({ runIds: [RUN_ID] }) as Awaited<ReturnType<NonNullable<Parameters<typeof readStepOutput>[4]>['readThreadRunIds']>>,
    runOutsideToken: async () => false,
  }
  const user = { id: 'owner-1' } as Parameters<typeof readStepOutput>[0]

  const liveOutput = await readStepOutput(user, RUN_ID, `${RUN_ID}:tc-live`, {}, deps)
  assert.deepEqual(liveOutput, {
    toolCallId: 'tc-live',
    toolName: 'bash',
    status: 'running',
    output: 'line 1\nline 2\n',
    offset: 0,
    totalLength: 14,
    hasMore: false,
  })
  const liveCancel = await cancelStepCall(user, RUN_ID, `${RUN_ID}:tc-live`, deps)
  assert.equal(liveCancel, 'unsupported')

  // Once final non-preliminary output arrives, status transitions to ok and cancel returns notRunning.
  latestRow = {
    callId: 'tc-live',
    type: 'tool-output-available',
    output: { exitCode: 0, output: 'done' },
    errorText: null,
    toolName: 'bash',
    preliminary: false,
  }
  const doneOutput = await readStepOutput(user, RUN_ID, `${RUN_ID}:tc-live`, {}, deps)
  assert.equal(doneOutput?.status, 'ok')
  const doneCancel = await cancelStepCall(user, RUN_ID, `${RUN_ID}:tc-live`, deps)
  assert.equal(doneCancel, 'notRunning')
  assert.ok(executedSql.every((s) => s.includes("(chunk->'preliminary' = 'true'::jsonb) AS preliminary")))
})

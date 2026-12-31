import test from 'node:test'
import assert from 'node:assert/strict'
import { chainChunks, commandResult, runIsActive, runSummaryText, runSummaryView, threadStepKind } from './issue-run-conversation'

test('commandResult validates Codex combined output and integer/null exit codes', () => {
  assert.deepEqual(commandResult({ exitCode: 0, output: 'ok\n' }), { exitCode: 0, output: 'ok\n' })
  assert.deepEqual(commandResult({ exitCode: 2, output: 'failure output' }), { exitCode: 2, output: 'failure output' })
  assert.deepEqual(commandResult({ exitCode: null, output: '' }), { exitCode: null, output: '' })
  assert.equal(commandResult('plain output'), null)
  assert.equal(commandResult({ exitCode: 1.5, output: 'bad' }), null)
  assert.equal(commandResult(null), null)
})

test('only active run states offer messages; completed history stays readable', () => {
  for (const state of ['queued', 'preparing', 'running', 'waiting_input', 'finishing']) assert.equal(runIsActive(state), true)
  for (const state of ['succeeded', 'stopped', 'failed', 'cancelled', 'unknown']) assert.equal(runIsActive(state), false)
})

test('a run row shows the report summary, else the first error line, else nothing', () => {
  assert.equal(runSummaryText({ report: { summary: ' Fixed the login loop. ' }, error: null }), 'Fixed the login loop.')
  assert.equal(runSummaryText({ report: { summary: '' }, error: '\nDevice offline\nretrying' }), 'Device offline')
  assert.equal(runSummaryText({ report: 'raw', error: null }), null)
  assert.equal(runSummaryText({ report: null, error: null }), null)
})

test('summary provenance preserves the exact report, error fallback and empty display choices', () => {
  for (const report of [{ summary: '' }, { summary: ' \n\t' }, { summary: null }, null, 'raw', []]) {
    assert.deepEqual(runSummaryView({ report, error: '\n Device offline\nretrying' }), { summary: 'Device offline', summarySource: 'error' })
    assert.deepEqual(runSummaryView({ report, error: null }), { summary: null, summarySource: null })
  }
  assert.deepEqual(runSummaryView({ report: { summary: ' Fixed the login loop. ' }, error: 'Stale error' }),
    { summary: 'Fixed the login loop.', summarySource: 'report' })
})

test('chainChunks scopes chunk and toolCall ids per run and preserves copied markers', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 10, 2, 0, 0, s))
  const rows = [
    { runId: 'r1', seq: -1, chunk: { type: 'text-delta', id: 't1', delta: 'Copied.' }, at: at(0) },
    { runId: 'r1', seq: 1, chunk: { type: 'tool-input-available', toolCallId: 'a', toolName: 'Edit' }, at: at(2) },
    { runId: 'r2', seq: 1, chunk: { type: 'text-delta', id: 't1', delta: 'Second.' }, at: at(10) },
    { runId: 'r2', seq: 2, chunk: { type: 'data-run-stage', data: { stage: 'worktree', ms: 10, ok: true } }, at: at(11) },
  ]
  const scoped = chainChunks(rows)
  assert.deepEqual(scoped.map(row => row.chunk.id ?? row.chunk.toolCallId), ['r1:t1', 'r1:a', 'r2:t1', 'r2:#2'])
  assert.equal(scoped[0].copied, true)
  assert.equal('copied' in scoped[1], false)
})

test('command step kinds match the supported shell aliases and harness tools', () => {
  for (const name of ['Bash', 'bash', 'shell', 'execute']) assert.equal(threadStepKind(name), 'shell')
  assert.equal(threadStepKind('Read'), 'read')
  assert.equal(threadStepKind('Grep'), 'search')
  assert.equal(threadStepKind('apply_patch'), 'edit')
  for (const name of ['mcp__mikka__record_decision', 'tool']) assert.equal(threadStepKind(name), 'other')
})

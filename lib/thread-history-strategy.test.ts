import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { canAppendHistoryWindow, resolveThreadHistoryRunScope } from './thread-history-strategy'

test('resolveThreadHistoryRunScope reads directly by threadId without invoking legacy Run Chain (#4072)', async () => {
  let directCalls = 0
  let legacyCalls = 0

  const direct = await resolveThreadHistoryRunScope({
    threadId: '  thread-42  ',
    resolveRunIdsByThreadId: async id => {
      directCalls++
      assert.equal(id, 'thread-42')
      return ['run-a', 'run-b', 'run-a', '  ']
    },
    resolveLegacyRunChain: async () => {
      legacyCalls++
      return ['run-legacy']
    },
  })

  assert.deepEqual(direct, {
    source: 'thread_id_direct',
    threadId: 'thread-42',
    runIds: ['run-a', 'run-b'],
    fallbackUsed: false,
  })
  assert.equal(directCalls, 1)
  assert.equal(legacyCalls, 0, 'legacy Run Chain must never be walked when threadId is present')
})

test('resolveThreadHistoryRunScope uses explicit R4 legacy Run Chain fallback only when threadId is absent', async () => {
  let legacyCalls = 0
  const fallback = await resolveThreadHistoryRunScope({
    threadId: null,
    resolveRunIdsByThreadId: async () => assert.fail('direct threadId resolver should not run when threadId is null'),
    resolveLegacyRunChain: async () => {
      legacyCalls++
      return ['run-old-1', 'run-old-2', 'run-old-1']
    },
  })

  assert.equal(fallback.source, 'legacy_run_chain_fallback')
  assert.equal(fallback.threadId, null)
  assert.deepEqual(fallback.runIds, ['run-old-1', 'run-old-2'])
  assert.equal(fallback.fallbackUsed, true)
  assert.equal(fallback.compat.policyRule, 'R4')
  assert.equal(fallback.compat.trackingIssue, '#4072')
  assert.equal(fallback.compat.adr, '2026-12-06-1325')
  assert.equal(legacyCalls, 1)

  const empty = await resolveThreadHistoryRunScope({
    threadId: '   ',
    resolveLegacyRunChain: async () => [''],
  })
  assert.equal(empty.source, 'legacy_run_chain_fallback')
  assert.deepEqual(empty.runIds, [])
})

test('canAppendHistoryWindow validates chain identity and cursor membership', () => {
  const cases: ReadonlyArray<readonly [Parameters<typeof canAppendHistoryWindow>[0], boolean]> = [
    [{ chain: 'r1,r2', runIds: ['r1', 'r2'], afterChain: 'r1,r2', afterRunId: 'r2' }, true],
    [{ chain: 'r1,r2', runIds: ['r1', 'r2'], afterChain: 'r1', afterRunId: 'r1' }, false],
    [{ chain: 'r1,r2', runIds: ['r1', 'r2'], afterChain: 'r1,r2', afterRunId: 'r3' }, false],
    [{ chain: 'r1,r2', runIds: ['r1', 'r2'], afterChain: undefined, afterRunId: 'r1' }, false],
  ]

  for (const [input, expected] of cases) {
    assert.equal(canAppendHistoryWindow(input), expected)
  }
})

test('production callers in app/actions/agents.ts and lib/thread-history-read.ts are wired with zero dead barrel re-exports', () => {
  const readerSource = readFileSync(new URL('./thread-history-read.ts', import.meta.url), 'utf8')
  assert.match(readerSource, /export async function readThreadHistoryByTarget\b/)
  assert.match(readerSource, /export async function readLatestThreadHistoryByTarget\b/)
  assert.match(readerSource, /resolveThreadHistoryRunScope\(target\)/)
  assert.doesNotMatch(readerSource, /export \{[\s\S]*from '\.\/thread-history-strategy'/)

  const actionsSource = readFileSync(new URL('../app/actions/agents.ts', import.meta.url), 'utf8')
  assert.match(actionsSource, /readThreadHistoryByTarget\(buildHistoryTarget\(row, runIds\), 'before', position\)/)
  assert.match(actionsSource, /readLatestThreadHistoryByTarget\(buildHistoryTarget\(row, runIds\), history\.after\)/)
})

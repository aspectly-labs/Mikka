import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  LEGACY_RUN_CHAIN_COMPAT_META,
  canAppendHistoryWindow,
  dedupeNonEmptyRunIds,
  planThreadHistoryRead,
  resolveThreadHistoryRunScope,
} from './thread-history-strategy'

test('planThreadHistoryRead prefers threadId direct lookup over legacy runIds and fails closed when empty (#4072)', () => {
  assert.deepEqual(
    planThreadHistoryRead({ threadId: '  thread-1  ', legacyRunIds: ['run-legacy-1'] }),
    { ok: true, source: 'thread_id_direct', threadId: 'thread-1', fallbackUsed: false },
  )

  assert.deepEqual(
    planThreadHistoryRead({ threadId: null, legacyRunIds: ['run-1', 'run-1', '  ', 'run-2'] }),
    {
      ok: true,
      source: 'legacy_run_chain_fallback',
      threadId: null,
      runIds: ['run-1', 'run-2'],
      fallbackUsed: true,
      compat: LEGACY_RUN_CHAIN_COMPAT_META,
    },
  )

  assert.deepEqual(planThreadHistoryRead({ threadId: '   ', legacyRunIds: [''] }), {
    ok: false,
    code: 'thread_history_target_required',
  })
  assert.deepEqual(dedupeNonEmptyRunIds(undefined), [])
})

test('resolveThreadHistoryRunScope reads directly by threadId without invoking legacy Run Chain (#4072)', async () => {
  let directCalls = 0
  let legacyCalls = 0

  const direct = await resolveThreadHistoryRunScope({
    threadId: 'thread-42',
    resolveRunIdsByThreadId: async id => {
      directCalls++
      assert.equal(id, 'thread-42')
      return ['run-a', 'run-b', 'run-a']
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
      return ['run-old-1', 'run-old-2']
    },
  })

  assert.deepEqual(fallback, {
    source: 'legacy_run_chain_fallback',
    threadId: null,
    runIds: ['run-old-1', 'run-old-2'],
    fallbackUsed: true,
    compat: LEGACY_RUN_CHAIN_COMPAT_META,
  })
  assert.equal(legacyCalls, 1)
  assert.equal(LEGACY_RUN_CHAIN_COMPAT_META.policyRule, 'R4')
  assert.equal(LEGACY_RUN_CHAIN_COMPAT_META.trackingIssue, '#4072')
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

test('lib/thread-history-read.ts wires Thread-ID-first entrypoints to resolveThreadHistoryRunScope', () => {
  const source = readFileSync(new URL('./thread-history-read.ts', import.meta.url), 'utf8')
  assert.match(source, /export async function readThreadHistoryByTarget\b/)
  assert.match(source, /export async function readLatestThreadHistoryByTarget\b/)
  assert.match(source, /resolveThreadHistoryRunScope\(target\)/)
  assert.match(source, /canAppendHistoryWindow\(/)
})

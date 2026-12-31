import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  contextUsageFromCounts, CONTEXT_SEGMENT_KEYS, PROMPT_BUDGET_TOKENS,
} from './context-usage'
import { contextCharsStatement } from './tenant-data/context-usage'

const zero = { ascii: 0, other: 0 }
const empty = { prompt: zero, task: zero, messages: zero, conversation: zero }
const task = { ascii: 6, other: 0 }

test('estimate ASCII in groups of four, then add each non-ASCII code point', () => {
  const tokens = (ascii: number, other: number) =>
    contextUsageFromCounts({ ...empty, prompt: { ascii, other } }).promptUsed
  assert.equal(tokens(0, 0), 0)
  assert.equal(tokens(4, 0), 1)
  assert.equal(tokens(5, 0), 2)
  assert.equal(tokens(0, 4), 4)
  assert.ok(tokens(0, 4) > tokens(8, 0))
  assert.equal(tokens(8, 2), 4)
  assert.equal(tokens(-8, 2), 2)
  assert.equal(tokens(2, 1), 2)
  assert.equal(tokens(0, 1), 1)
})

test('the estimate says it is an estimate, and never claims a window or a threshold', () => {
  const usage = contextUsageFromCounts({ ...empty, prompt: { ascii: 21, other: 0 }, task })
  // A person must not be able to read this as a provider measurement.
  assert.equal(usage.estimated, true)
  // Mikka stores no context window and a task thread never folds: both stay null.
  assert.equal(usage.windowTokens, null)
  assert.equal(usage.compactAtTokens, null)
})

test('the brief and the conversation add up, with the task counted once', () => {
  const usage = contextUsageFromCounts({
    ...empty,
    prompt: { ascii: 68, other: 0 },
    task: { ascii: 16, other: 0 },
    messages: { ascii: 16, other: 0 },
  })
  assert.equal(usage.promptUsed, 17)
  assert.equal(usage.used, 21)
  assert.deepEqual(usage.segments, [
    { key: 'rules', tokens: 13 },
    { key: 'conversation', tokens: 8 },
  ])
})

test('the segments are a strict partition of used, so a screen never has to guess a gap', () => {
  const usage = contextUsageFromCounts({
    prompt: { ascii: 21, other: 0 },
    task,
    messages: { ascii: 5, other: 2 },
    conversation: { ascii: 9, other: 0 },
  })
  assert.equal(usage.used, 13)
  assert.equal(usage.segments.reduce((total, segment) => total + segment.tokens, 0), usage.used)
  // Largest first, so a bar reads left to right in the same order its legend does.
  const tokens = usage.segments.map(segment => segment.tokens)
  assert.deepEqual(tokens, [...tokens].sort((a, b) => b - a))
})

test('a segment with no text is absent, and every unreadable key is named instead of counted as zero', () => {
  // A run with no brief and nothing said yet: no measured segment at all.
  const usage = contextUsageFromCounts(empty)
  assert.equal(usage.segments.length, 0)
  assert.equal(usage.used, 0)
  // All seven still account for themselves: measured or named, never silently dropped.
  const named = [...usage.segments.map(segment => segment.key), ...usage.unmeasured].sort()
  assert.deepEqual(named, [...CONTEXT_SEGMENT_KEYS].sort())
  assert.equal(new Set(named).size, CONTEXT_SEGMENT_KEYS.length)
})

test('the harness owns segments this host never stores, so they are unmeasured', () => {
  const usage = contextUsageFromCounts({ ...empty, prompt: { ascii: 21, other: 0 }, task })
  for (const key of ['system', 'tools', 'mcp', 'environment', 'skills'] as const) assert.ok(usage.unmeasured.includes(key), key)
})

test('the budget is the brief cap in the same unit, not a context window', () => {
  const usage = contextUsageFromCounts({ ...empty, prompt: task, task })
  // The device protocol caps the last user block at 100_000 characters.
  assert.equal(usage.promptBudget, PROMPT_BUDGET_TOKENS)
  assert.equal(usage.promptBudget, Math.ceil(100_000 / 4))
  // A brief at the cap reads as exactly the budget.
  const cap = { ascii: 100_000, other: 0 }
  const full = contextUsageFromCounts({ ...empty, prompt: cap, task: cap })
  assert.equal(full.promptUsed, usage.promptBudget)
})

test('the model is reported when the run recorded one, and null when it did not', () => {
  assert.equal(contextUsageFromCounts({ ...empty, model: 'gpt-6-luna' }).model, 'gpt-6-luna')
  assert.equal(contextUsageFromCounts(empty).model, null)
  assert.equal(contextUsageFromCounts({ ...empty, model: null }).model, null)
})

test('the query returns no text and excludes preliminary streaming tool snapshots', () => {
  const [sqlText, params] = contextCharsStatement(['00000000-0000-4000-8000-000000000001'], '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001')
  const selected = sqlText.slice(sqlText.indexOf('SELECT\n    (SELECT ascii'))
  for (const column of ['promptAscii', 'promptOther', 'taskAscii', 'taskOther', 'messageAscii', 'messageOther', 'conversationAscii', 'conversationOther']) {
    assert.match(selected, new RegExp(`AS "${column}"`))
  }
  assert.doesNotMatch(selected, /^\s*(?:prompt|text|chunk|txt|delta|output|errorText),?$/m)
  assert.match(selected, /length\(/)
  assert.match(sqlText, /coalesce\(chunk->'preliminary', 'false'::jsonb\) <> 'true'::jsonb/)
  assert.equal(params.length, 7)
})

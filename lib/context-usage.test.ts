import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  contextUsage, contextUsageFromCounts, CONTEXT_SEGMENT_KEYS, CONTEXT_CHARS_SQL, PROMPT_BUDGET_TOKENS,
} from './context-usage'

const brief = (task: string, rules: string) => `${task}\n\n${rules}`
const promptTokens = (text: string) => contextUsage({ prompt: text, task: '', messages: [], chunks: [] }).promptUsed

test('a token is about four ASCII characters, and anything else one', () => {
  assert.equal(promptTokens(''), 0)
  assert.equal(promptTokens('abcd'), 1)
  assert.equal(promptTokens('abcde'), 2)
  // Chinese runs close to a token a character, and is not divided by four.
  assert.equal(promptTokens('你好世界'), 4)
  assert.ok(promptTokens('你好世界') > promptTokens('hello wo'))
  // The counts are the only input, and negative counts cannot subtract.
  const zero = { ascii: 0, other: 0 }
  assert.equal(contextUsageFromCounts({ prompt: { ascii: 8, other: 2 }, task: zero, messages: zero, conversation: zero }).promptUsed, 4)
  assert.equal(contextUsageFromCounts({ prompt: { ascii: -8, other: 2 }, task: zero, messages: zero, conversation: zero }).promptUsed, 2)
  // Multi-code-unit characters count as one non-ASCII character, matching Postgres length().
  assert.equal(promptTokens('ab你'), 2)
  assert.equal(promptTokens('😀'), 1)
})

test('the estimate says it is an estimate, and never claims a window or a threshold', () => {
  const usage = contextUsage({ prompt: brief('# Task', 'Host guidance'), task: '# Task', messages: [], chunks: [] })
  // A person must not be able to read this as a provider measurement.
  assert.equal(usage.estimated, true)
  // Mikka stores no context window and a task thread never folds: both stay null.
  assert.equal(usage.windowTokens, null)
  assert.equal(usage.compactAtTokens, null)
})

test('the brief and the conversation add up, with the task counted once', () => {
  const prompt = brief('# Fix the parser', 'Host guidance that is longer than the task itself.')
  const usage = contextUsage({ prompt, task: '# Fix the parser', messages: ['What about tabs?'], chunks: [] })
  // The brief's whole text is `promptUsed`, never the task twice.
  assert.equal(usage.promptUsed, promptTokens(prompt))
  // The task is the person's words, so it belongs to the conversation.
  assert.equal(usage.segments.find(segment => segment.key === 'conversation')!.tokens,
    promptTokens('# Fix the parser') + promptTokens('What about tabs?'))
  // And the rest of the brief is the host's rules.
  assert.equal(usage.segments.find(segment => segment.key === 'rules')!.tokens,
    promptTokens(prompt) - promptTokens('# Fix the parser'))
})

test('the segments are a strict partition of used, so a screen never has to guess a gap', () => {
  const prompt = brief('# Task', 'Host guidance')
  const usage = contextUsage({
    prompt, task: '# Task',
    messages: ['hello', '你好'],
    chunks: [{ chunk: { type: 'text-delta', delta: 'an answer' } }, { chunk: { type: 'start' } }],
  })
  assert.equal(usage.segments.reduce((total, segment) => total + segment.tokens, 0), usage.used)
  // Largest first, so a bar reads left to right in the same order its legend does.
  const tokens = usage.segments.map(segment => segment.tokens)
  assert.deepEqual(tokens, [...tokens].sort((a, b) => b - a))
})

test('a segment with no text is absent, and every unreadable key is named instead of counted as zero', () => {
  // A run with no brief and nothing said yet: no measured segment at all.
  const empty = contextUsage({ prompt: '', task: '', messages: [], chunks: [] })
  assert.equal(empty.segments.length, 0)
  assert.equal(empty.used, 0)
  // All seven still account for themselves: measured or named, never silently dropped.
  const named = [...empty.segments.map(segment => segment.key), ...empty.unmeasured].sort()
  assert.deepEqual(named, [...CONTEXT_SEGMENT_KEYS].sort())
  assert.equal(new Set(named).size, CONTEXT_SEGMENT_KEYS.length)
})

test('the harness owns segments this host never stores, so they are unmeasured', () => {
  const usage = contextUsage({ prompt: brief('# Task', 'Host guidance'), task: '# Task', messages: [], chunks: [] })
  for (const key of ['system', 'tools', 'mcp', 'environment', 'skills'] as const) assert.ok(usage.unmeasured.includes(key), key)
})

test('the budget is the brief cap in the same unit, not a context window', () => {
  const usage = contextUsage({ prompt: '# Task', task: '# Task', messages: [], chunks: [] })
  // lib/run-prompt.ts caps the brief at 100_000 characters.
  assert.equal(usage.promptBudget, PROMPT_BUDGET_TOKENS)
  assert.equal(usage.promptBudget, Math.ceil(100_000 / 4))
  // A brief at the cap reads as exactly the budget.
  const full = contextUsage({ prompt: 'a'.repeat(100_000), task: 'a'.repeat(100_000), messages: [], chunks: [] })
  assert.equal(full.promptUsed, usage.promptBudget)
})

test('the conversation counts what the agent said, not the frames that carry no words', () => {
  const chunkTokens = (chunk: Record<string, unknown>) =>
    contextUsage({ prompt: '', task: '', messages: [], chunks: [{ chunk }] }).used
  assert.equal(chunkTokens({ type: 'text-delta', delta: 'hello' }), 2)
  assert.equal(chunkTokens({ type: 'reasoning-delta', delta: 'thinking' }), 2)
  assert.equal(chunkTokens({ type: 'tool-output-available', output: 'a file' }), 2)
  assert.equal(chunkTokens({ type: 'tool-output-error', errorText: 'it failed' }), 3)
  // Usage receipts, start/finish frames and run state say nothing the model reads back.
  assert.equal(chunkTokens({ type: 'data-usage', data: { inputTokens: 10 }, delta: 'x', output: 'x', errorText: 'x' }), 0)
  assert.equal(chunkTokens({ type: 'start', delta: 'x' }), 0)
  assert.equal(chunkTokens({ type: 'finish' }), 0)
  assert.equal(chunkTokens({ type: 'data-run-state', data: { state: 'running' } }), 0)
  assert.equal(chunkTokens({ type: 'text-delta' }), 0)
})

test('the task is counted once even when it does not open the brief', () => {
  const prompt = 'Check guidance first.\n\n# Fix the parser\n\nHost rules'
  const usage = contextUsage({ prompt, task: '# Fix the parser', messages: [], chunks: [] })
  assert.equal(usage.promptUsed, promptTokens(prompt))
  assert.equal(usage.used, promptTokens(prompt))
  // And it belongs to the conversation, not to the host's rules.
  assert.equal(usage.segments.find(segment => segment.key === 'conversation')!.tokens, promptTokens('# Fix the parser'))
  assert.equal(usage.segments.find(segment => segment.key === 'rules')!.tokens,
    promptTokens(prompt) - promptTokens('# Fix the parser'))
})

test('the model is reported when the run recorded one, and null when it did not', () => {
  assert.equal(contextUsage({ prompt: '# T', task: '# T', messages: [], chunks: [], model: 'gpt-6-luna' }).model, 'gpt-6-luna')
  assert.equal(contextUsage({ prompt: '# T', task: '# T', messages: [], chunks: [] }).model, null)
  assert.equal(contextUsage({ prompt: '# T', task: '# T', messages: [], chunks: [], model: null }).model, null)
})

test('the SQL counts the same characters and over the same frames', () => {
  const text = 'a你b😀c'
  assert.equal(promptTokens(text), 3)
  assert.match(CONTEXT_CHARS_SQL, /'text-delta','reasoning-delta'/)
  assert.match(CONTEXT_CHARS_SQL, /'tool-output-available'/)
  assert.match(CONTEXT_CHARS_SQL, /'tool-output-error'/)
  assert.match(CONTEXT_CHARS_SQL, /ANY\(\$1::uuid\[\]\)/)
  assert.match(CONTEXT_CHARS_SQL, /id = \$2/)
})

test('the query returns no text, so a cursor read stays small', () => {
  const selected = CONTEXT_CHARS_SQL.slice(CONTEXT_CHARS_SQL.indexOf('SELECT\n    (SELECT ascii'))
  for (const column of ['promptAscii', 'promptOther', 'taskAscii', 'taskOther', 'messageAscii', 'messageOther', 'conversationAscii', 'conversationOther']) {
    assert.match(selected, new RegExp(`AS "${column}"`))
  }
  assert.doesNotMatch(selected, /^\s*(?:prompt|text|chunk|txt|delta|output|errorText),?$/m)
  assert.match(selected, /length\(/)
})

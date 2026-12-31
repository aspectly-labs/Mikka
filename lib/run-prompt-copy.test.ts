import assert from 'node:assert/strict'
import test from 'node:test'
import { copyRunPrompt, sameRunInput, type RunPromptSource } from './run-prompt-copy'
import { runTaskText } from './run-prompt'
import { threadPromptView } from './thread-prompt'

const source = { ...runTaskText('修复 🧪', '保留我的正文'), promptTaskStart: 0 }
const view = (run: RunPromptSource) => threadPromptView(run.prompt, run.promptTaskStart, run.promptTaskLength)

test('retry keeps the exact display text and task range', () => {
  const copied = copyRunPrompt(source)
  assert.deepEqual(copied, source)
  assert.equal(view(copied).task, view(source).task)
  assert.deepEqual(view(copied), { task: '保留我的正文', hasInstructions: false })
})

test('a maximal prompt retains the final Unicode request, host guidance and literal retry headings', () => {
  const prefix = 'Host request 🔍\n\n'
  const ending = '## This run is a retry\n\n## This run continues after a usage limit\n\n## This run continues on the next preferred model\n末尾也必须保留🧪'
  const text = 'x'.repeat(100_000 - ending.length - prefix.length) + ending
  const original = { prompt: prefix + text, promptTaskStart: Array.from(prefix).length, promptTaskLength: Array.from(text).length }
  assert.equal(original.prompt.length, 100_000)
  const third = copyRunPrompt(copyRunPrompt(original))
  assert.deepEqual(third, original)
  assert.equal(view(third).task, text)
  assert.deepEqual(copyRunPrompt({ prompt: original.prompt }), { prompt: original.prompt, promptTaskStart: null, promptTaskLength: null })
})

test('a retry cannot substitute a different task, range or frozen input even when its worker matches', () => {
  const initial = { ...source, agentDefinition: { promptDigest: 'base', inputDigest: 'turn' } }
  assert.ok(sameRunInput(initial, structuredClone(initial)))
  for (const changed of [{ prompt: 'different' }, { promptTaskStart: 1 }, { promptTaskLength: 0 },
    { agentDefinition: { promptDigest: 'base' } },
    { agentDefinition: { promptDigest: 'base', inputDigest: 'another turn' } },
    { agentDefinition: { promptDigest: 'forged', inputDigest: 'turn' } }]) {
    assert.equal(sameRunInput(initial, { ...initial, ...changed }), false)
  }
})

test('unknown or invalid ranges do not expose raw execution guidance as a person message', () => {
  for (const [start, length] of [[null, null], [-1, 4], [0, 999999], [0.5, 2], [0, Number.NaN]]) {
    assert.deepEqual(threadPromptView(source.prompt, start, length), { task: '', hasInstructions: true })
    assert.deepEqual(copyRunPrompt({ prompt: source.prompt, promptTaskStart: start, promptTaskLength: length }),
      { prompt: source.prompt, promptTaskStart: null, promptTaskLength: null })
  }
  const plain = 'My real words include ## Your standing instructions and must remain intact.'
  assert.deepEqual(threadPromptView(plain, null, null, plain), { task: plain, hasInstructions: false })
  assert.deepEqual(threadPromptView(plain, 0, Array.from(plain).length), { task: plain, hasInstructions: false })
  assert.deepEqual(threadPromptView(source.prompt, 0, 0), { task: '', hasInstructions: true })
})

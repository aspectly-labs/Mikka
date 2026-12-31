import assert from 'node:assert/strict'
import test from 'node:test'
import { replyOnlyModel } from './model'
import { createForemanStreamFlusher, ForemanStreamParser } from './stream-parser'
import type { ForemanStreamChunk } from './contract'

function feedReply(chunks: string[], extras: Array<{ type: string; [key: string]: unknown }> = []): ForemanStreamChunk[] {
  const parser = new ForemanStreamParser()
  const emitted: ForemanStreamChunk[] = []
  for (const part of extras) emitted.push(...parser.consume(part))
  emitted.push(...parser.consume({ type: 'tool-input-start', id: 'c1', toolName: 'eve__reply' }))
  for (const delta of chunks) emitted.push(...parser.consume({ type: 'tool-input-delta', id: 'c1', delta }))
  emitted.push(...parser.consume({ type: 'tool-input-end', id: 'c1' }))
  emitted.push(...parser.finish())
  return emitted
}

test('ForemanStreamParser streams answer and question text incrementally across arbitrary escapes and chunk splits', () => {
  const payload = JSON.stringify({ kind: 'answer', text: 'Hello "world"\nLine 2 \\ path\t\u4f60\u597d!' })
  const slices: string[] = []
  for (let i = 0; i < payload.length; i += 2) slices.push(payload.slice(i, i + 2))
  const events = feedReply(slices)
  const text = events.filter(e => e.type === 'text-delta').map(e => e.delta).join('')
  assert.equal(text, 'Hello "world"\nLine 2 \\ path\t\u4f60\u597d!')
  assert.ok(events.filter(e => e.type === 'text-delta').length > 3, 'must emit multiple incremental deltas, not one final blob')
  assert.equal(events.at(-1)?.type, 'text-end')
})

test('ForemanStreamParser buffers text until kind is known, then flushes for question or suppresses for execution/research', () => {
  const questionEvents = feedReply(['{"text":"Which ', 'branch?","ki', 'nd":"question"}'])
  assert.equal(questionEvents.filter(e => e.type === 'text-delta').map(e => e.delta).join(''), 'Which branch?')
  assert.equal(questionEvents.at(-1)?.type, 'text-end')

  for (const kind of ['execution', 'research']) {
    const before = feedReply([`{"kind":"${kind}","text":"Internal worker brief"}`])
    assert.deepEqual(before.filter(e => e.type === 'text-delta'), [])
    const after = feedReply([`{"text":"Internal worker brief","kind":"${kind}"}`])
    assert.deepEqual(after.filter(e => e.type === 'text-delta'), [])
  }
})

test('ForemanStreamParser resets all per-call state cleanly on subsequent eve__reply tool-input-start', () => {
  const parser = new ForemanStreamParser()
  // Call 1: aborted mid-execution with unclosed skip state / buffered text
  parser.consume({ type: 'tool-input-start', id: 'call_1', toolName: 'eve__reply' })
  parser.consume({ type: 'tool-input-delta', id: 'call_1', delta: '{"text":"stale-brief","extra":{"nested":"open' })
  // Call 2: fresh answer call must not inherit call_1 kind, bufferedText, or skipDepth
  const out: ForemanStreamChunk[] = []
  out.push(...parser.consume({ type: 'tool-input-start', id: 'call_2', toolName: 'eve__reply' }))
  out.push(...parser.consume({ type: 'tool-input-delta', id: 'call_2', delta: '{"kind":"answer","text":"Fresh reply"}' }))
  out.push(...parser.consume({ type: 'tool-input-end', id: 'call_2' }))
  out.push(...parser.finish())
  assert.equal(out.filter(e => e.type === 'text-delta').map(e => e.delta).join(''), 'Fresh reply')
  assert.equal(out.at(-1)?.type, 'text-end')
})

test('ForemanStreamParser streams reasoning deltas, masks credentials mid-stream, and validates data-card payloads', () => {
  const parser = new ForemanStreamParser()
  const out: ForemanStreamChunk[] = []
  const fakeSecret = 'ghp_1234567890abcdef1234567890abcdef'
  out.push(...parser.consume({ type: 'reasoning-delta', delta: 'Checking ' }))
  out.push(...parser.consume({ type: 'reasoning-delta', delta: 'config...' }))
  out.push(...parser.consume({ type: 'reasoning-end' }))
  out.push(...parser.consume({ type: 'tool-input-start', id: 'c2', toolName: 'eve__reply' }))
  out.push(...parser.consume({ type: 'tool-input-delta', id: 'c2', delta: `{"kind":"answer","text":"Leak ${fakeSecret.slice(0, 12)}` }))
  out.push(...parser.consume({ type: 'tool-input-delta', id: 'c2', delta: `${fakeSecret.slice(12)} done"}` }))
  out.push(...parser.consume({ type: 'tool-input-end', id: 'c2' }))
  out.push(...parser.consume({
    type: 'tool-call',
    toolName: 'eve__reply',
    input: {
      kind: 'answer',
      text: 'Summary',
      cards: [
        { version: 1, id: 'c-metric', kind: 'ui_spec', nodes: [{ id: 'm1', type: 'metric', label: 'Status', value: 'OK' }] },
        { version: 1, id: 'bad', kind: 'permission_approval', title: 'Forbidden' },
      ],
    },
  }))
  out.push(...parser.finish())

  assert.equal(out.filter(e => e.type === 'reasoning-delta').map(e => e.delta).join(''), 'Checking config...')
  assert.ok(out.some(e => e.type === 'reasoning-end'))
  const streamedText = out.filter(e => e.type === 'text-delta').map(e => e.delta).join('')
  assert.ok(!streamedText.includes(fakeSecret), 'secret must be masked before leaving stream parser')
  assert.ok(streamedText.includes('[secret:github-token]'))
  const cards = out.filter(e => e.type === 'data-card')
  assert.equal(cards.length, 1)
  assert.equal(cards[0].card.id, 'c-metric')
})

test('replyOnlyModel restricts tools to eve__reply and taps doStream without altering downstream chunks', async () => {
  const pushed: ForemanStreamChunk[][] = []
  let seenTools: unknown
  const sourceParts = [
    { type: 'reasoning-delta', id: 'r1', delta: 'Thinking' },
    { type: 'reasoning-end', id: 'r1' },
    { type: 'tool-input-start', id: 'call_1', toolName: 'eve__reply' },
    { type: 'tool-input-delta', id: 'call_1', delta: '{"kind":"answer","text":"Hel' },
    { type: 'tool-input-delta', id: 'call_1', delta: 'lo live!"}' },
    { type: 'tool-input-end', id: 'call_1' },
  ]
  const baseModel = {
    specificationVersion: 'v4' as const,
    provider: 'test',
    modelId: 'test-model',
    supportedUrls: {},
    doGenerate: async () => { throw new Error('unused') },
    async doStream(options: { tools?: Array<{ type: string; name: string }> }) {
      seenTools = options.tools
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of sourceParts) controller.enqueue(part)
            controller.close()
          },
        }),
      }
    },
  }
  const wrapped = replyOnlyModel(baseModel as never, {
    flushIntervalMs: 1,
    onStream: async batch => { pushed.push(batch) },
  })
  const result = await wrapped.doStream({
    tools: [
      { type: 'function', name: 'eve__reply' },
      { type: 'function', name: 'bash' },
    ],
  } as never)
  const observed: unknown[] = []
  const reader = result.stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    observed.push(value)
  }
  assert.deepEqual(seenTools, [{ type: 'function', name: 'eve__reply' }])
  assert.deepEqual(observed, sourceParts)
  const all = pushed.flat()
  assert.equal(all.filter(c => c.type === 'reasoning-delta').map(c => c.delta).join(''), 'Thinking')
  assert.equal(all.filter(c => c.type === 'text-delta').map(c => c.delta).join(''), 'Hello live!')
})

test('createForemanStreamFlusher coalesces consecutive deltas and isolates transient transport errors', async () => {
  const received: ForemanStreamChunk[][] = []
  let calls = 0
  const warn = console.warn
  console.warn = () => {}
  try {
    const flusher = createForemanStreamFlusher(async batch => {
      calls += 1
      if (calls === 1) throw new Error('transient_network_blip')
      received.push(batch)
    }, 50)
    flusher.push([{ type: 'text-delta', delta: 'first' }, { type: 'text-end' }])
    flusher.push([
      { type: 'text-delta', delta: 'a' },
      { type: 'text-delta', delta: 'b' },
      { type: 'text-end' },
    ])
    await flusher.close()
  } finally {
    console.warn = warn
  }
  assert.equal(calls, 2)
  assert.deepEqual(received, [[{ type: 'text-delta', delta: 'ab' }, { type: 'text-end' }]])
})

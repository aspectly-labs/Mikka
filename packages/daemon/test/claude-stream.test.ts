import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { expect, it } from 'vitest'
import { claudeChunks } from '../src/adapters/claude'
import { ClaudeContentStream } from '../src/adapters/claude-stream'

it('renders partial Claude output before completion, without replaying final blocks or hiding tools', () => {
  const stream = new ClaudeContentStream()
  const event = (event: object, parent: string | null = null) =>
    claudeChunks({ type: 'stream_event', event, parent_tool_use_id: parent } as SDKMessage, undefined, stream)
  const final = (id: string, content: object[], parent: string | null = null) =>
    claudeChunks({ type: 'assistant', message: { id, content }, parent_tool_use_id: parent } as SDKMessage, undefined, stream)
  event({ type: 'message_start', message: { id: 'a' } })
  event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  expect(event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你' } })).toEqual([
    { type: 'text-start', id: 'a-0' }, { type: 'text-delta', id: 'a-0', delta: '你' },
  ])
  event({ type: 'message_start', message: { id: 'b' } }, 'tool')
  expect(event({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'step' } }, 'tool'))
    .toContainEqual({ type: 'reasoning-delta', id: 'b-0', delta: 'step' })
  expect(final('b', [{ type: 'thinking', thinking: 'step' }], 'tool')).toEqual([])
  expect(event({ type: 'content_block_stop', index: 0 }, 'tool')).toEqual([{ type: 'reasoning-end', id: 'b-0' }])
  expect(event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } })).toEqual([
    { type: 'text-delta', id: 'a-0', delta: '好' },
  ])
  expect(event({ type: 'content_block_stop', index: 0 })).toEqual([{ type: 'text-end', id: 'a-0' }])
  expect(event({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '正文' } }))
    .toContainEqual({ type: 'text-delta', id: 'a-1', delta: '正文' })
  expect(event({ type: 'content_block_stop', index: 1 })).toEqual([{ type: 'text-end', id: 'a-1' }])
  event({ type: 'message_stop' })
  const tool = { type: 'tool_use', name: 'Read', id: 'read', input: { path: 'README.md' } }
  expect(final('a', [{ type: 'text', text: '你好' }, { type: 'text', text: '正文' }, tool])).toEqual([
    { type: 'tool-input-available', toolCallId: 'read', toolName: 'Read', input: tool.input },
  ])
  expect(final('c', [{ type: 'text', text: 'no deltas' }])).toContainEqual({
    type: 'text-delta', id: 'c-0', delta: 'no deltas',
  })
})

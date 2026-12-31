import type { SDKPartialAssistantMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RunChunk } from '../chunks'

type Part = 'text' | 'reasoning'
type Block = { id: string; kind: Part; open: boolean; awaitingFinal: boolean }
type Output = { id: string; blocks: Map<number, Block> }

/** The SDK emits stream events and then a complete assistant frame for
 * each block. Frames have different UUIDs. Match by message and block order
 * within each producer, including interleaved subagents. */
export class ClaudeContentStream {
  private readonly messages = new Map<string | null, Output>()

  received(parent: string | null, messageId: string, kind: Part) {
    const message = this.messages.get(parent)
    if (message?.id !== messageId) return false
    for (const block of message.blocks.values()) {
      if (block.kind !== kind || !block.awaitingFinal) continue
      block.awaitingFinal = false
      return true
    }
    return false
  }

  read({ event, parent_tool_use_id: parent }: SDKPartialAssistantMessage): RunChunk[] {
    if (event.type === 'message_start') {
      this.messages.set(parent, { id: event.message.id, blocks: new Map() })
      return []
    }
    const message = this.messages.get(parent)
    if (!message || !('index' in event)) return []
    const { index } = event
    let block = message.blocks.get(index)
    if (event.type === 'content_block_stop' && block?.open) {
      block.open = false
      return [{ type: `${block.kind}-end`, id: block.id }]
    }
    const part = event.type === 'content_block_start' ? event.content_block
      : event.type === 'content_block_delta' ? event.delta : undefined
    if (!part) return []
    const text = part.type === 'text' || part.type === 'text_delta' ? part.text
      : part.type === 'thinking' || part.type === 'thinking_delta' ? part.thinking : ''
    if (!text) return []
    const chunks: RunChunk[] = []
    if (!block) {
      const kind = part.type === 'text' || part.type === 'text_delta' ? 'text' : 'reasoning'
      block = { id: `${message.id}-${index}`, kind, open: true, awaitingFinal: true }
      message.blocks.set(index, block)
      chunks.push({ type: `${kind}-start`, id: block.id })
    }
    chunks.push({ type: `${block.kind}-delta`, id: block.id, delta: text })
    return chunks
  }

  finish(): RunChunk[] {
    const chunks: RunChunk[] = []
    for (const { blocks } of this.messages.values()) {
      for (const { open, id, kind } of blocks.values()) if (open) chunks.push({ type: `${kind}-end`, id })
    }
    this.messages.clear()
    return chunks
  }
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAgentHistoryImport } from './agent-history-import'

const entry = {
  sourceId: 'a'.repeat(64),
  provider: 'claude_code',
  sessionId: 'session-one',
  title: 'Title',
  projectPath: null,
  createdAt: null,
  updatedAt: null,
  messageCount: 1,
}

test('accepts a bounded transcript and rejects empty or oversized transcripts', () => {
  const transcript = { ...entry, truncated: false, messages: [{ role: 'user', text: 'hello', at: null }] }
  assert.equal(parseAgentHistoryImport(transcript)?.sessionId, 'session-one')
  assert.equal(parseAgentHistoryImport({ ...transcript, messages: [] }), null)
  assert.equal(parseAgentHistoryImport({ ...transcript, messages: [{ role: 'user', text: 'x'.repeat(500001), at: null }] }), null)
})

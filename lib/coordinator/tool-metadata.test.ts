import assert from 'node:assert/strict'
import test from 'node:test'
import type { ModelMessage } from 'ai'
import { chatItems, type ChatTool } from './context'
import { enrichMobileChatTool } from './mobile-tool-projection'

type Metadata = { target?: string; displayName?: string; errorCode?: string; errorDetail?: string }
const at = new Date('2026-11-05T12:00:00Z')

function stored(name: string, call: object, result: object): ChatTool & Metadata {
  const messages = [
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call', toolName: name, ...call }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call', toolName: name, ...result }] },
  ] as unknown as ModelMessage[]
  return chatItems(messages.map((message, index) => ({ position: index + 1, createdAt: at, message })))[0].activity!.tools[0]
}

test('a projected failure keeps its code even when the visible output has been cut', () => {
  const tool = stored('get_factory_task', { target: 'ALEX-45' }, { status: 'error', errorCode: 'factoryNotFound', outputPreview: `{"a": "${'x'.repeat(193)}` })
  assert.equal(tool.state, 'error')
  assert.equal(tool.errorCode, 'factoryNotFound')
  assert.equal(tool.target, 'ALEX-45')
  assert.equal(tool.displayName, 'Get factory task')
  assert.equal(tool.output!.includes('factoryNotFound'), false, 'the failure does not depend on the cut preview')
  assert.equal(enrichMobileChatTool(tool).status, 'failed')
})

test('only a failed projection carries valid error identifiers', () => {
  const tool = stored('dispatch_run', {}, { status: 'error', errorCode: 'worker_spawn_failed', errorDetail: 'cli_not_installed' })
  assert.equal(tool.state, 'error')
  assert.equal(tool.errorCode, 'worker_spawn_failed')
  assert.equal(tool.errorDetail, 'cli_not_installed')
  const invalid = stored('read_file', {}, { status: 'error', errorCode: 'notFound\n', errorDetail: 'private provider prose' })
  assert.equal(invalid.state, 'error')
  assert.equal(invalid.errorCode, undefined)
  assert.equal(invalid.errorDetail, undefined)
  const listed = stored('list_issues', {}, { status: 'done', outputPreview: '{"items": [{"error": "notFound"}]}', errorCode: 'notFound' })
  assert.equal(listed.state, 'done')
  assert.equal(listed.errorCode, undefined)
})

test('the chat uses projected targets and operation names independently of a cut input', () => {
  const inputPreview = `{"a": "${'x'.repeat(193)}`
  const query = 'find the latest deployment'
  const tool = stored('web_search', { inputPreview, target: query }, { status: 'done' })
  assert.equal(tool.target, query)
  assert.equal(tool.input, inputPreview)
  for (const name of ['github_call', 'call_personal_mcp_tool']) {
    const call = stored(name, { inputPreview, operationName: 'pull_request_read', target: 'alexj11324/Mikka' }, { status: 'done' })
    assert.equal(call.target, 'alexj11324/Mikka')
    assert.equal(call.displayName, `${name === 'github_call' ? 'GitHub' : 'MCP'} · Pull request read`)
  }
})

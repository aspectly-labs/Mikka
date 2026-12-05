import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { agentHistory, readAgentHistory } from './agent-history'

async function fixture<T>(run: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'mikka-agent-history-'))
  try { return await run(home) } finally { await rm(home, { recursive: true, force: true }) }
}

test('discovers Claude Code and Codex histories without exposing raw file paths', () => fixture(async home => {
  const claudeDir = join(home, '.claude', 'projects', '-Users-alex-code-Mikka')
  await mkdir(claudeDir, { recursive: true })
  await writeFile(join(claudeDir, 'claude-session.jsonl'), [
    JSON.stringify({ type: 'user', sessionId: 'claude-one', cwd: '/home/ubuntu/repos/Mikka-history', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'Fix the flaky test' }] } }),
    JSON.stringify({ type: 'assistant', sessionId: 'claude-one', timestamp: '2026-01-01T00:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'I reproduced it.' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'pnpm test' } }] } }),
    JSON.stringify({ type: 'user', sessionId: 'claude-one', timestamp: '2026-01-01T00:01:01Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '1 passed', is_error: true }] } }),
    JSON.stringify({ type: 'assistant', sessionId: 'claude-one', timestamp: '2026-01-01T00:01:02Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_search', name: 'tool_search_tool_regex', input: { pattern: 'Read' } }] } }),
    JSON.stringify({ type: 'user', sessionId: 'claude-one', timestamp: '2026-01-01T00:01:03Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_search', content: { type: 'tool_search_tool_search_result', tool_references: [{ type: 'tool_reference', tool_name: 'Read' }] } }] } }),
  ].join('\n'))
  const codexDir = join(home, '.codex', 'sessions', '2026', '01', '02')
  await mkdir(codexDir, { recursive: true })
  await writeFile(join(codexDir, 'rollout-codex-one.jsonl'), [
    JSON.stringify({ timestamp: '2026-01-02T00:00:00Z', type: 'session_meta', payload: { id: 'codex-one', cwd: '/home/ubuntu/repos/Mikka-history' } }),
    JSON.stringify({ timestamp: '2026-01-02T00:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Review the diff' }] } }),
    JSON.stringify({ timestamp: '2026-01-02T00:00:02Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The diff is safe.' }] } }),
  ].join('\n'))

  const entries = await agentHistory(home)
  assert.equal(entries.length, 2)
  assert.deepEqual(new Set(entries.map(entry => entry.provider)), new Set(['claude_code', 'codex']))
  assert.ok(entries.every(entry => /^[a-f0-9]{64}$/.test(entry.sourceId)))
  assert.equal(JSON.stringify(entries).includes(home), false)
  assert.equal(JSON.stringify(entries).includes('Fix the flaky test'), false)
  const claude = entries.find(entry => entry.provider === 'claude_code')!
  assert.equal(claude.sessionId, 'claude-one')
  assert.equal(claude.title, 'Mikka-history')
  assert.equal(claude.projectPath, '/home/ubuntu/repos/Mikka-history')
  assert.equal(claude.messageCount, 6)
  const claudeRead = await readAgentHistory(claude.sourceId, home)
  assert.equal(claudeRead.status, 'ok')
  if (claudeRead.status === 'ok') {
    const failed = claudeRead.transcript.messages.find(message => message.toolCallId === 'toolu_1' && message.toolOutput)
    assert.equal(failed?.toolError, true)
    const search = claudeRead.transcript.messages.find(message => message.toolCallId === 'toolu_search' && message.toolOutput)
    assert.equal(search?.text, 'Read')
  }
}))

test('reads a discovered transcript by opaque id and rejects renderer-controlled ids', () => fixture(async home => {
  const dir = join(home, '.codex', 'sessions')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'rollout-one.jsonl'), JSON.stringify({ timestamp: '2026-01-02T00:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } }))
  const [entry] = await agentHistory(home)
  const read = await readAgentHistory(entry.sourceId, home)
  assert.equal(read.status, 'ok')
  if (read.status !== 'ok') return
  assert.equal(read.transcript.messages.length, 1)
  assert.equal(read.transcript.messages[0]?.text, 'hello')
  assert.deepEqual(await readAgentHistory('../secret', home), { status: 'invalid_input' })
  assert.deepEqual(await readAgentHistory('0'.repeat(64), home), { status: 'not_found' })
}))

test('omits corrupt files and files outside size limits instead of failing discovery', () => fixture(async home => {
  const dir = join(home, '.claude', 'projects', '-tmp-x')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'bad.jsonl'), '{not json\n'.repeat(10))
  await writeFile(join(dir, 'large.jsonl'), 'x'.repeat(5 * 1024 * 1024 + 1))
  assert.deepEqual(await agentHistory(home), [])
}))

test('does not follow a history-directory symlink outside the official root', () => fixture(async home => {
  const outside = join(home, 'outside')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'secret.jsonl'), JSON.stringify({ type: 'user', sessionId: 'outside', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'secret' } }))
  const projects = join(home, '.claude', 'projects')
  await mkdir(projects, { recursive: true })
  await symlink(outside, join(projects, '-tmp-linked'), 'dir')
  assert.deepEqual(await agentHistory(home), [])
}))

test('bounds long transcripts instead of making them unreadable for import', () => fixture(async home => {
  const dir = join(home, '.claude', 'projects', '-tmp-long')
  await mkdir(dir, { recursive: true })
  const lines = [JSON.stringify({ type: 'user', sessionId: 'long', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'start' } })]
  for (let index = 0; index < 30; index++) lines.push(JSON.stringify({ type: 'assistant', sessionId: 'long', timestamp: `2026-01-01T00:01:${String(index).padStart(2, '0')}Z`, message: { role: 'assistant', content: 'x'.repeat(20_000) } }))
  await writeFile(join(dir, 'long.jsonl'), lines.join('\n'))
  const [entry] = await agentHistory(home)
  const read = await readAgentHistory(entry.sourceId, home)
  assert.equal(read.status, 'ok')
  if (read.status !== 'ok') return
  assert.equal(read.transcript.truncated, true)
  assert.equal(read.transcript.messages[0]?.text, 'start')
  assert.ok(read.transcript.messages.reduce((total, message) => total + message.text.length, 0) <= 500_000)
}))

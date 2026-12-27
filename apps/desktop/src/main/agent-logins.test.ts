import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentSearchPath, parseClaudeStatus, parseCliPresence, parseCodexStatus } from './agent-logins'

const probe = (stdout: string, extra: Partial<{ missing: boolean; stderr: string }> = {}) => ({ missing: false, stderr: '', ...extra, stdout })

test('Claude Code: subscription with its plan, API key, signed out, missing, unreadable', () => {
  assert.deepEqual(parseClaudeStatus(probe('{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}')), { login: 'subscription', plan: 'max' })
  assert.deepEqual(parseClaudeStatus(probe('{"loggedIn":true,"authMethod":"oauth_token"}')), { login: 'subscription', plan: null })
  assert.deepEqual(parseClaudeStatus(probe('{"loggedIn":true,"authMethod":"api_key"}')), { login: 'api-key', plan: null })
  assert.deepEqual(parseClaudeStatus(probe('{"loggedIn":false}')), { login: 'signed-out', plan: null })
  assert.deepEqual(parseClaudeStatus(probe('', { missing: true })), { login: 'missing', plan: null })
  assert.deepEqual(parseClaudeStatus(probe('not json')), { login: 'unknown', plan: null })
  // A plan name that is not a short label never reaches the renderer.
  assert.deepEqual(parseClaudeStatus(probe('{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"<script>"}')), { login: 'subscription', plan: null })
})

test('Codex: ChatGPT login, API key, signed out, missing', () => {
  assert.deepEqual(parseCodexStatus(probe('Logged in using ChatGPT')), { login: 'subscription', plan: null })
  assert.deepEqual(parseCodexStatus(probe('', { stderr: 'Logged in using an API key - sk-***' })), { login: 'api-key', plan: null })
  assert.deepEqual(parseCodexStatus(probe('Not logged in')), { login: 'signed-out', plan: null })
  assert.deepEqual(parseCodexStatus(probe('', { missing: true })), { login: 'missing', plan: null })
})

test('read-only local CLI presence: Antigravity (agy) and Grok Build (formerly Cursor) fallback', () => {
  assert.deepEqual(
    parseCliPresence('antigravity', 'stream-json', [{ command: 'agy', probe: probe('agy 1.2.0') }]),
    { id: 'antigravity', status: 'installed', transport: 'stream-json', command: 'agy', plan: null },
  )
  assert.deepEqual(
    parseCliPresence('antigravity', 'stream-json', [{ command: 'agy', probe: probe('', { missing: true }) }]),
    { id: 'antigravity', status: 'missing', transport: 'stream-json', command: null, plan: null },
  )
  // Prefers new `grok` binary, falls back to legacy `agent` / `cursor-agent`.
  assert.deepEqual(
    parseCliPresence('grok_build', 'acp', [
      { command: 'grok', probe: probe('grok 2.0.0') },
      { command: 'agent', probe: probe('agent 1.0.0') },
    ]),
    { id: 'grok_build', status: 'installed', transport: 'acp', command: 'grok', plan: null },
  )
  assert.deepEqual(
    parseCliPresence('grok_build', 'acp', [
      { command: 'grok', probe: probe('', { missing: true }) },
      { command: 'agent', probe: probe('agent 1.0.0') },
    ]),
    { id: 'grok_build', status: 'installed', transport: 'acp', command: 'agent', plan: null },
  )
})

test('the search path adds the usual install folders once', () => {
  const path = agentSearchPath('/usr/bin:/usr/local/bin', 'darwin', '/Users/a')
  assert.deepEqual(path.split(':'), ['/usr/bin', '/usr/local/bin', '/Users/a/.local/bin', '/Users/a/.claude/local', '/Users/a/.opencode/bin', '/opt/homebrew/bin'])
  assert.equal(agentSearchPath('C:\\bin', 'win32', 'C:\\Users\\a'), 'C:\\bin')
})

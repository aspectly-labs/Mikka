import assert from 'node:assert/strict'
import childProcess, { execFile } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { homedir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { agentLogins } from './agent-logins'

type Reply = (error: { code: string } | null, stdout: string, stderr: string) => void

function commands(t: TestContext) {
  const outputs: Record<string, { stdout?: string; stderr?: string } | undefined> = {}
  const paths = new Set<string>()
  const mock = t.mock.method(childProcess, 'execFile', (command: string, args: string[], options: { env: { PATH: string } }, reply: Reply) => {
    paths.add(options.env.PATH)
    if (command === 'claude') assert.deepEqual(args, ['auth', 'status', '--json'])
    else if (command === 'codex') assert.deepEqual(args, ['login', 'status'])
    else assert.deepEqual(args, ['--version'])
    const output = outputs[command]
    reply(output ? null : { code: 'ENOENT' }, output?.stdout ?? '', output?.stderr ?? '')
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  assert.equal(execFile, mock)
  return { outputs, paths }
}

test('local login status includes only safe plan labels and maps to device readiness', async t => {
  const { outputs } = commands(t)
  for (const [command, output, login, plan, status] of [
    ['claude', { stdout: '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}' }, 'subscription', 'max', 'ready'],
    ['claude', { stdout: '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"<script>"}' }, 'subscription', null, 'ready'],
    ['claude', { stdout: '{"loggedIn":true,"authMethod":"oauth_token"}' }, 'subscription', null, 'ready'],
    ['claude', { stdout: '{"loggedIn":true,"authMethod":"api_key"}' }, 'api-key', null, 'ready'],
    ['claude', { stdout: '{"loggedIn":false}' }, 'signed-out', null, 'signed-out'],
    ['claude', { stdout: 'not json' }, 'unknown', null, 'installed'],
    ['claude', undefined, 'missing', null, 'missing'],
    ['codex', { stdout: 'Logged in using ChatGPT' }, 'subscription', null, 'ready'],
    ['codex', { stderr: 'Logged in using an API key - sk-***' }, 'api-key', null, 'ready'],
    ['codex', { stdout: 'Not logged in' }, 'signed-out', null, 'signed-out'],
    ['codex', { stdout: 'unexpected' }, 'unknown', null, 'installed'],
    ['codex', undefined, 'missing', null, 'missing'],
  ] as const) {
    outputs[command] = output
    const result = await agentLogins()
    const claude = command === 'claude'
    assert.deepEqual(claude ? result.claudeCode : result.codex, { login, plan })
    assert.deepEqual(result.localAgents?.[claude ? 0 : 1], {
      id: claude ? 'claude_code' : 'codex', transport: claude ? 'sdk' : 'rpc',
      status, command: output ? command : null, plan,
    })
  }
})

test('version probes distinguish Grok CLI from Grok Build and prefer agent over cursor-agent', async t => {
  const { outputs } = commands(t)
  for (const command of ['agy', 'grok', 'agent', 'cursor-agent']) outputs[command] = { stdout: '1.2.0' }
  const present = (await agentLogins()).localAgents!
  assert.deepEqual(present.find(p => p.id === 'antigravity'), { id: 'antigravity', status: 'installed', transport: 'stream-json', command: 'agy', plan: null })
  assert.equal(present.find(p => p.id === 'grok')?.command, 'grok')
  assert.deepEqual(present.find(p => p.id === 'grok_build'), { id: 'grok_build', status: 'installed', transport: 'acp', command: 'agent', plan: null })
  outputs.agy = outputs.agent = undefined
  const missing = (await agentLogins()).localAgents!
  assert.deepEqual(missing.find(p => p.id === 'antigravity'), { id: 'antigravity', status: 'missing', transport: 'stream-json', command: null, plan: null })
  assert.deepEqual(missing.find(p => p.id === 'grok_build'), { id: 'grok_build', status: 'installed', transport: 'acp', command: 'cursor-agent', plan: null })
  outputs['cursor-agent'] = undefined
  const cliOnly = (await agentLogins()).localAgents!
  assert.deepEqual(cliOnly.find(p => p.id === 'grok_build'), { id: 'grok_build', status: 'missing', transport: 'acp', command: null, plan: null })
})

const home = homedir()
for (const [platform, PATH, expected] of [
  ['darwin', '/usr/bin:/usr/local/bin', `/usr/bin:/usr/local/bin:${home}/.local/bin:${home}/.claude/local:${home}/.opencode/bin:/opt/homebrew/bin`],
  ['win32', 'C:\\bin', 'C:\\bin'],
] as const) {
  test(`the ${platform} search path adds the usual install folders once`, async t => {
    t.mock.property(process, 'platform', platform)
    t.mock.property(process, 'env', { PATH })
    const { paths } = commands(t)
    await agentLogins()
    assert.deepEqual([...paths], [expected])
  })
}

import { afterEach, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import { createServer, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { createMikkaMcpBackend, mikkaMcpToolCatalogue, type MikkaMcpProfile } from '../src/agents/mikka-mcp-backend.mjs'
import { prepareMikkaMcpBridge } from '../src/agents/mikka-mcp-bridge'
import { cleanupTempDirs, tempDir } from './helpers'

// Exercise the actual MCP implementation installed with the official SDK.
const sdkRequire = createRequire(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'))
const { Client } = sdkRequire('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = sdkRequire('@modelcontextprotocol/sdk/inMemory.js')

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); cleanupTempDirs() })
const token = 'mkw_' + 'A'.repeat(43)
const catalogue = JSON.stringify({ version: 1, tool: {
  name: 'record_decision', title: 'Record a decision', description: 'Canonical synthetic catalogue',
  inputSchema: { type: 'object', properties: { idempotencyKey: { type: 'string' } }, required: ['idempotencyKey'], additionalProperties: false },
  annotations: { idempotentHint: true },
} })
function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function fixture(profileSkills = false) {
  const root = tempDir('mikka-shared-mcp-'), repo = join(root, 'repo'), captures = join(root, 'captures')
  mkdirSync(repo); mkdirSync(captures)
  execFileSync('git', ['init', '--quiet', repo])
  execFileSync('git', ['-C', repo, '-c', 'user.name=Local Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '--quiet', '-m', 'fixture'])
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/project.git'])
  const config = { handoffFile: join(root, 'handoff.json'), repositoryRoot: repo, capturesDir: captures, captureRoots: [repo],
    profileSkillsDir: profileSkills ? tempDir('mikka-profile-skills-') : undefined,
    artifactRoot: repo,
    decisionUrl: 'http://127.0.0.1:1/not-requested', decisionToken: token, decisionCatalogue: catalogue, env: { PATH: process.env.PATH } }
  const profile = { repositorySelection: true, profileSkills, captures: true, artifactInspection: true, decisionCatalogue: catalogue }
  return { root, repo, captures, config, profile }
}
function authority() {
  const abort = new AbortController()
  let live = true
  return { signal: abort.signal, assertLive() { if (!live) throw new Error('Revoked') },
    revoke() { live = false }, abort: () => abort.abort() }
}
type Reply = { result?: { tools?: { name: string }[]; content?: { type: string; text: string }[]; isError?: boolean }; error?: { code: number; message: string } }
function call(name: string, args: unknown = {}) {
  return { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }
}
async function stdio(config: Omit<ReturnType<typeof fixture>['config'], 'decisionCatalogue'> & { decisionCatalogue?: string; preparedOnly?: boolean }) {
  const child = spawn(process.execPath, [resolve(import.meta.dirname, '../src/agents/mikka-mcp.mjs'),
    '--handoff', config.handoffFile, '--captures', config.capturesDir, '--capture-root', config.captureRoots[0],
    ...(config.profileSkillsDir ? ['--profile-skills', config.profileSkillsDir] : []),
    '--factory-artifacts', config.artifactRoot,
    '--repository-selection', config.repositoryRoot], { stdio: ['pipe', 'pipe', 'pipe'], env: {
      PATH: process.env.PATH, MIKKA_DECISION_MCP_URL: config.decisionUrl, MIKKA_DECISION_MCP_TOKEN: config.decisionToken,
      MIKKA_DECISION_MCP_CATALOGUE: config.decisionCatalogue,
      ...(config.preparedOnly ? { MIKKA_DECISION_MCP_PREPARED_ONLY: '1' } : {}),
    } })
  child.stderr.resume()
  const ended = once(child, 'close')
  const pending = new Map<number, (reply: Reply) => void>()
  const lines = createInterface({ input: child.stdout })
  lines.on('line', text => { const value = JSON.parse(text); pending.get(value.id)?.(value); pending.delete(value.id) })
  let id = 0
  cleanups.push(async () => { child.stdin.end(); await ended; lines.close() })
  return { child, ended, request(method: string, params: unknown = {}) {
    const next = ++id
    return new Promise<Reply>((done, reject) => {
      const timer = setTimeout(() => { pending.delete(next); reject(new Error('stdio reply missing')) }, 5000)
      pending.set(next, reply => { clearTimeout(timer); done(reply) })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n')
    })
  } }
}
async function sdk(profile: MikkaMcpProfile) {
  const bridge = prepareMikkaMcpBridge(profile)
  const client = new Client({ name: 'anonymous-local-fixture', version: '1' })
  const [host, consumer] = InMemoryTransport.createLinkedPair()
  await bridge.server.instance.connect(host)
  await client.connect(consumer)
  cleanups.push(async () => { await client.close(); await bridge.server.instance.close(); await bridge.close() })
  return { bridge, client }
}
async function httpServer(reply?: (id: number, response: ServerResponse) => void) {
  const calls: { authorization?: string; method: string; params: unknown }[] = []
  const entered = deferred(), closed = deferred()
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString())
    calls.push({ authorization: request.headers.authorization, method: body.method, params: body.params })
    response.on('close', () => closed.resolve())
    entered.resolve()
    if (reply) reply(body.id, response)
    else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'recorded' }] },
    }))
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture address missing')
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())) })
  return { url: 'http://127.0.0.1:' + address.port + '/mikka/api/mcp', calls, entered, closed }
}

it.each([false, true])('keeps the real stdio and official SDK catalogues identical with profileSkills=%s', async profileSkills => {
  const f = fixture(profileSkills), pipe = await stdio(f.config), { bridge, client } = await sdk(f.profile)
  const old = await pipe.request('tools/list')
  const actual = await client.listTools()
  expect(actual.tools).toEqual(old.result!.tools)
  expect(actual.tools.map((tool: { name: string }) => tool.name)).toEqual(['submit', 'request_help', 'ask_human', 'report_blocked',
    'record_decision', 'pr_status', 'watch_pr', 'stop_pr_watch', 'switch_repository',
    ...(profileSkills ? ['load_skill'] : []), 'submit_capture', 'inspect_artifact', 'inspect_repository'])
  f.profile.captures = false // Later edits cannot change the frozen SDK profile sent to the worker.
  await bridge.bind(f.config, authority())
  expect((await client.listTools()).tools).toEqual(actual.tools)
  expect(existsSync(f.config.handoffFile)).toBe(false)
})

it('forwards each PR subscription tool to the bound endpoint through both native transports', async () => {
  const api = await httpServer(), f = fixture()
  const config = { ...f.config, decisionUrl: api.url }
  const pipe = await stdio(config), { bridge, client } = await sdk(f.profile)
  await bridge.bind(config, authority())
  const calls = [
    { name: 'watch_pr', arguments: { url: 'https://github.com/example/project/pull/7', headSha: 'a'.repeat(40) } },
    { name: 'stop_pr_watch', arguments: {} },
  ]
  for (const params of calls) {
    const reply = await pipe.request('tools/call', params)
    expect(reply.result?.isError).not.toBe(true)
    expect(await client.callTool(params)).toEqual(reply.result)
  }
  expect(api.calls).toEqual(calls.flatMap(params => Array.from({ length: 2 }, () => ({
    authorization: 'Bearer ' + token, method: 'tools/call', params,
  }))))
  expect(existsSync(f.config.handoffFile)).toBe(false)
})

it('advertises only real static metadata and refuses all unbound or mid-bind tool work', async () => {
  const f = fixture(), { bridge, client } = await sdk(f.profile)
  await expect(client.callTool({ name: 'submit', arguments: { summary: 'unbound' } })).rejects.toThrow('Mikka MCP binding unavailable')
  expect(existsSync(f.config.handoffFile)).toBe(false)
  const binding = bridge.bind(f.config, authority())
  await expect(client.callTool({ name: 'submit', arguments: { summary: 'binding' } })).rejects.toMatchObject({ code: -32603 })
  await binding
  expect(existsSync(f.config.handoffFile)).toBe(false)
  const result = await client.callTool({ name: 'submit', arguments: { summary: 'bound' } })
  expect(result.isError).not.toBe(true)
  expect(JSON.parse(readFileSync(f.config.handoffFile, 'utf8'))).toMatchObject({ kind: 'submit', summary: 'bound' })
})

it('omits Mikka questions from the prewarmed SDK catalogue and rejects direct calls with native input', async () => {
  const f = fixture(), { bridge, client } = await sdk({ ...f.profile, nativeInput: true })
  const names = (await client.listTools()).tools.map((tool: { name: string }) => tool.name)
  await bridge.bind({ ...f.config, nativeInput: true }, authority())
  for (const name of ['request_help', 'ask_human']) {
    expect(names).not.toContain(name)
    await expect(client.callTool({ name, arguments: { question: 'Choose one' } })).rejects.toThrow()
  }
  expect(existsSync(f.config.handoffFile)).toBe(false)
})

it('retains the same handoff, capture bounds and repository selection handlers after one binding', async () => {
  const f = fixture(), { bridge, client } = await sdk(f.profile)
  await bridge.bind(f.config, authority())
  await client.callTool({ name: 'ask_human', arguments: { question: 'Choose one' } })
  expect(JSON.parse(readFileSync(f.config.handoffFile, 'utf8'))).toMatchObject({ kind: 'ask', question: { question: 'Choose one', kind: 'decision' } })
  const same = await client.callTool({ name: 'switch_repository', arguments: { repository: 'example/project', reason: 'same repository' } })
  expect(JSON.stringify(same)).toContain('already_active')
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])
  const inside = join(f.repo, 'image.png'), outside = join(f.root, 'outside.png')
  writeFileSync(inside, png); writeFileSync(outside, png)
  expect((await client.callTool({ name: 'submit_capture', arguments: { path: outside, title: 'outside' } })).isError).toBe(true)
  expect(readdirSync(f.captures)).toEqual([])
  expect((await client.callTool({ name: 'submit_capture', arguments: { path: inside, title: 'inside' } })).isError).not.toBe(true)
  expect(readdirSync(f.captures).filter(file => file.endsWith('.png'))).toHaveLength(1)
})

it('uses the original business fetch, exact bound bearer and canonical claim catalogue without discovery or fallback storage', async () => {
  const api = await httpServer(), f = fixture(), { bridge, client } = await sdk(f.profile)
  await bridge.bind({ ...f.config, decisionUrl: api.url }, authority())
  await client.listTools()
  expect(api.calls).toEqual([])
  expect(await client.callTool({ name: 'record_decision', arguments: { idempotencyKey: 'same-key' } }))
    .toMatchObject({ content: [{ type: 'text', text: 'recorded' }] })
  expect(api.calls).toEqual([{ authorization: 'Bearer ' + token, method: 'tools/call',
    params: { name: 'record_decision', arguments: { idempotencyKey: 'same-key' } } }])
  expect(existsSync(f.config.handoffFile)).toBe(false)
  await expect(client.callTool({ name: 'arbitrary_remote_tool', arguments: {} })).rejects.toThrow('Mikka MCP binding unavailable')
  expect(api.calls).toHaveLength(1)
})

it('forwards pr_status to the bound worker endpoint with the exact bearer and returns its result verbatim', async () => {
  const api = await httpServer((_id, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    jsonrpc: '2.0', id: _id, result: { content: [{ type: 'text', text: JSON.stringify({ issueId: 'issue-1', branch: 'mikka/mik-1', pullRequest: { url: 'https://github.com/example/project/pull/7', number: 7, state: 'open' }, checks: { counts: { passed: 3, failed: 1, pending: 0, skipped: 0 } } }) }] },
  })))
  const f = fixture(), { bridge, client } = await sdk(f.profile)
  await bridge.bind({ ...f.config, decisionUrl: api.url }, authority())
  const result = await client.callTool({ name: 'pr_status', arguments: {} })
  expect(result.isError).not.toBe(true)
  expect(JSON.parse((result.content as { type: string; text: string }[])[0].text)).toMatchObject({ branch: 'mikka/mik-1', pullRequest: { number: 7 } })
  expect(api.calls).toEqual([{ authorization: 'Bearer ' + token, method: 'tools/call', params: { name: 'pr_status', arguments: {} } }])
  expect(existsSync(f.config.handoffFile)).toBe(false)
})

it('returns a safe pr_status error without relaying transport detail on endpoint failure', async () => {
  const api = await httpServer((_id, response) => response.writeHead(500).end('server exploded'))
  const f = fixture(), { bridge, client } = await sdk(f.profile)
  await bridge.bind({ ...f.config, decisionUrl: api.url }, authority())
  const failed = await client.callTool({ name: 'pr_status', arguments: {} })
  expect(failed.isError).toBe(true)
  expect(JSON.stringify(failed.content)).not.toContain('server exploded')
  expect(api.calls).toHaveLength(1)
})

it('refuses direct worker delegation on both bound transports without contacting Mikka', async () => {
  const api = await httpServer(), f = fixture()
  const config = { ...f.config, decisionUrl: api.url }
  const pipe = await stdio(config), { bridge, client } = await sdk(f.profile)
  await bridge.bind(config, authority())
  const params = { name: 'delegate_subagent', arguments: { task: 'Review the new module', requestKey: 'k-1' } }
  expect((await pipe.request('tools/call', params)).error).toEqual({ code: -32602, message: 'Unknown tool: delegate_subagent' })
  await expect(client.callTool(params)).rejects.toThrow('Mikka MCP binding unavailable')
  expect(api.calls).toEqual([])
  expect(existsSync(f.config.handoffFile)).toBe(false)
})

it('neither advertises nor dispatches worker tools without a worker endpoint', async () => {
  const f = fixture(), backend = createMikkaMcpBackend({ ...f.config, decisionUrl: undefined, decisionToken: undefined, decisionCatalogue: undefined })
  cleanups.push(() => backend.close())
  const names = (await backend.tools()).map(tool => tool.name)
  for (const name of ['pr_status', 'arbitrary_remote_tool']) {
    expect(names).not.toContain(name)
    expect((await backend.handle(call(name))).error).toEqual({ code: -32602, message: 'Unknown tool: ' + name })
  }
  expect(existsSync(f.config.handoffFile)).toBe(false)
})

it.each(['missing', 'malformed', 'changed'] as const)('refuses a %s catalogue once without a remote discovery request', async mismatch => {
  const api = await httpServer(), f = fixture(), { bridge, client } = await sdk(f.profile)
  const context = { ...f.config, decisionUrl: api.url, decisionCatalogue: mismatch === 'missing' ? undefined
    : mismatch === 'malformed' ? 'not-json' : JSON.stringify({ ...JSON.parse(catalogue), tool: { ...JSON.parse(catalogue).tool, description: 'changed' } }) }
  await expect(bridge.bind(context, authority())).rejects.toThrow(/^Mikka MCP binding unavailable$/)
  await expect(bridge.bind(f.config, authority())).rejects.toThrow('Mikka MCP binding unavailable')
  await expect(client.callTool({ name: 'submit', arguments: { summary: 'refused' } })).rejects.toThrow('Mikka MCP binding unavailable')
  expect(api.calls).toEqual([])
  expect(existsSync(f.config.handoffFile)).toBe(false)
})

it('never transfers a bound backend to a second run or reads later mutated context values', async () => {
  const first = fixture(), second = fixture(), { bridge, client } = await sdk(first.profile)
  const input = { ...first.config }
  await bridge.bind(input, authority())
  input.handoffFile = second.config.handoffFile
  await expect(bridge.bind(second.config, authority())).rejects.toThrow('Mikka MCP binding unavailable')
  await client.callTool({ name: 'submit', arguments: { summary: 'first task only' } })
  expect(existsSync(first.config.handoffFile)).toBe(true)
  expect(existsSync(second.config.handoffFile)).toBe(false)
})

it.each(['predicate', 'signal'] as const)('refuses new work after local %s revocation without contacting a server', async mode => {
  const api = await httpServer(), f = fixture(), live = authority(), { bridge, client } = await sdk(f.profile)
  await bridge.bind({ ...f.config, decisionUrl: api.url }, live)
  if (mode === 'predicate') live.revoke()
  else live.abort()
  await expect(client.callTool({ name: 'record_decision', arguments: { idempotencyKey: 'refused' } })).rejects.toMatchObject({ code: -32603 })
  await expect(client.callTool({ name: 'submit', arguments: { summary: 'refused' } })).rejects.toMatchObject({ code: -32603 })
  expect(api.calls).toEqual([]); expect(existsSync(f.config.handoffFile)).toBe(false)
})

it('rechecks a local lease before an already queued call dispatches', async () => {
  const f = fixture(), live = authority(), backend = createMikkaMcpBackend(f.config, live)
  cleanups.push(() => backend.close())
  const pending = backend.handle(call('submit', { summary: 'revoked before dispatch' }))
  live.revoke()
  await expect(pending).rejects.toThrow('Revoked')
  expect(existsSync(f.config.handoffFile)).toBe(false)
})

it.each(['unbound', 'binding'] as const)('closes and drains a %s backend without permitting later activation', async state => {
  const f = fixture(), bridge = prepareMikkaMcpBridge(f.profile)
  const binding = state === 'binding' ? expect(bridge.bind(f.config, authority())).rejects.toThrow('Mikka MCP binding unavailable') : undefined
  await bridge.close()
  await binding
  expect(bridge.bound).toBe(false)
  await expect(bridge.bind(f.config, authority())).rejects.toThrow('Mikka MCP binding unavailable')
  expect(existsSync(f.config.handoffFile)).toBe(false)
})

it('aborts and drains a real held HTTP response body before closing the bound context', async () => {
  const api = await httpServer((_id, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.flushHeaders() })
  const f = fixture(), live = authority(), backend = createMikkaMcpBackend({ ...f.config, decisionUrl: api.url }, live)
  cleanups.push(() => backend.close())
  let settled = false
  const request = backend.handle(call('record_decision', { idempotencyKey: 'in-flight' })).then(value => { settled = true; return value })
  await api.entered.promise
  expect(settled).toBe(false)
  live.abort()
  await backend.close()
  expect(settled).toBe(true)
  expect(await request).toMatchObject({ result: { isError: true } })
  await api.closed.promise
  expect(api.calls).toHaveLength(1)
  expect(existsSync(f.config.handoffFile)).toBe(false)
})

it('keeps existing stdio EOF graceful while the original response body is still pending', async () => {
  const release = deferred()
  const api = await httpServer((id, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.flushHeaders()
    void release.promise.then(() => response.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'completed after EOF' }] } }))) })
  const f = fixture(), pipe = await stdio({ ...f.config, decisionUrl: api.url })
  const request = pipe.request('tools/call', { name: 'record_decision', arguments: { idempotencyKey: 'held' } })
  try {
    await api.entered.promise
    pipe.child.stdin.end()
    release.resolve()
    expect(await request).toMatchObject({ result: { content: [{ type: 'text', text: 'completed after EOF' }] } })
    expect(await pipe.ended).toEqual([0, null])
  } finally { release.resolve() }
})

it('does not expose mutable catalogue references or start business work during static metadata construction', async () => {
  const profile = { decisionCatalogue: catalogue }, first = mikkaMcpToolCatalogue(profile)
  first[0].name = 'changed'
  const bridge = prepareMikkaMcpBridge(profile)
  cleanups.push(() => bridge.close())
  const returned = bridge.tools(); returned[0].name = 'changed-again'
  expect(bridge.tools()[0].name).toBe('submit')
  expect(mikkaMcpToolCatalogue(profile)[0].name).toBe('submit')
})

it('advertises worker PR tools without record_decision across stdio and prewarmed SDK when decisionCatalogue is omitted', async () => {
  const api = await httpServer((id, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    jsonrpc: '2.0', id, result: { tools: [] },
  })))
  const f = fixture()
  const config = { ...f.config, decisionUrl: api.url, decisionCatalogue: undefined, workerTools: true, preparedOnly: true }
  const profile = { ...f.profile, decisionCatalogue: undefined, workerTools: true }
  const pipe = await stdio(config), { bridge, client } = await sdk(profile)
  const sdkBeforeBind = (await client.listTools()).tools.map((tool: { name: string }) => tool.name)
  expect(sdkBeforeBind).toContain('pr_status')
  expect(sdkBeforeBind).toContain('watch_pr')
  expect(sdkBeforeBind).toContain('stop_pr_watch')
  expect(sdkBeforeBind).not.toContain('record_decision')
  await bridge.bind(config, authority())
  const stdioListed = (await pipe.request('tools/list')).result!.tools!.map((tool: { name: string }) => tool.name)
  expect(stdioListed).toEqual(sdkBeforeBind)
  expect(api.calls).toEqual([])
})

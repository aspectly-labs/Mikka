import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { WebSocketServer } from 'ws'

// A complete packaged CLI startup plus the production Eve cold start can take
// over a minute on a shared builder. All HTTP and WebSocket traffic is local.
test('installed CLI runs a leased Eve job using only the selected server and local model', { timeout: 90_000 }, async t => {
  const root = process.env.MIKKA_DAEMON_DIST_DIR
  assert.ok(root && isAbsolute(root), 'Set MIKKA_DAEMON_DIST_DIR to the absolute build:local directory')
  const entry = join(root, 'mikka.js')
  await access(entry)
  assert.deepEqual(await readdir(join(root, 'mikka-local')), ['eve'])
  await access(join(root, 'mikka-local/eve/server/index.mjs'))
  const dataDir = await mkdtemp(join(tmpdir(), 'mikka-cli-'))
  const env = { PATH: dirname(process.execPath), HOME: dataDir, EVE_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1' }
  const token = () => 'orv_' + randomBytes(32).toString('base64url')
  const grant = token(), credential = token(), ownerId = 'owner', deviceId = randomUUID()
  const job = { ownerId, workspaceId: randomUUID(), botId: randomUUID(), threadId: randomUUID(), attemptId: randomUUID(),
    leaseId: randomUUID(), message: 'Which model answered?', model: 'device:second' }
  const models = ['device:default', job.model]
  const answer = { kind: 'answer', text: 'Device two' }
  const finished = Promise.withResolvers()
  let configured = false, delivered = false, completions = 0
  const model = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, undefined)
    if (request.url === '/v1/models') return response.end(JSON.stringify({ data: models.map(id => ({ id })) }))
    assert.equal(request.url, '/v1/chat/completions')
    let data = ''
    for await (const chunk of request) data += chunk
    const input = JSON.parse(data)
    assert.equal(input.model, job.model)
    assert.equal(data.includes(credential), false)
    assert.deepEqual(input.tools.map(tool => tool.function.name), ['eve__reply'])
    completions++
    const header = { id: 'chatcmpl-' + randomUUID(), created: 1, model: job.model, object: 'chat.completion.chunk' }
    const tool = { index: 0, type: 'function', id: 'call_' + randomUUID(), function: { name: 'eve__reply', arguments: JSON.stringify(answer) } }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const choice of [
      { index: 0, delta: { role: 'assistant', content: null, tool_calls: [tool] }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: 'tool_calls' },
    ]) response.write('data: ' + JSON.stringify({ ...header, choices: [choice] }) + '\n\n')
    response.end('data: [DONE]\n\n')
  })
  const server = createServer(async (request, response) => {
    const path = request.url.split('?')[0]
    const send = body => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const enroll = path === '/mikka/v1/devices/enroll'
    if (request.headers.authorization !== 'Bearer ' + (enroll ? grant : credential)) return response.writeHead(401).end()
    if (enroll) return send({ credential })
    if (path === '/mikka/v1/devices/session' && request.method === 'GET') return send({ ownerId })
    if (path === '/mikka/v1/devices/register') return send({ ownerId, deviceId, workspaceId: job.workspaceId, foremanModel: null })
    const base = '/mikka/v1/devices/' + deviceId
    assert.ok(path.startsWith(base + '/'))
    switch (path.slice(base.length)) {
      case '/gateway': return send({ url: 'ws://127.0.0.1:' + server.address().port + '/device', protocol: 'mikka-ticket-1-' + 'a'.repeat(64) })
      case '/report': return send({})
      case '/commands': return send({ commands: [] })
      case '/repos': return send({ repos: [] })
      case '/runs': return send({ runIds: [] })
      case '/foreman': {
        let wire = ''
        for await (const chunk of request) wire += chunk
        const body = JSON.parse(wire)
        if (body.action === 'configure') {
          configured = body.model !== null
          if (configured) assert.deepEqual(body.models, models)
          return send({ configured })
        }
        if (body.action === 'next') {
          if (!configured || delivered) return send({ job: null })
          delivered = true
          return send({ job })
        }
        assert.equal(body.leaseId, job.leaseId)
        assert.equal(body.attemptId, job.attemptId)
        if (body.action === 'check') return send({ active: configured })
        assert.equal(body.action, 'finish')
        finished.resolve(body.result)
        return send({ accepted: true })
      }
      default: assert.fail('Unexpected device request')
    }
  })
  const sockets = new WebSocketServer({ server, path: '/device' })
  sockets.on('connection', socket => socket.on('message', data => { if (String(data) === 'ping') socket.send('pong') }))
  let daemon
  t.after(async () => {
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const stopped = once(daemon, 'exit')
      daemon.kill('SIGTERM')
      const force = setTimeout(() => daemon.kill('SIGKILL'), 8_000)
      await stopped
      clearTimeout(force)
    }
    for (const client of sockets.clients) client.terminate()
    sockets.close()
    for (const listener of [server, model]) { listener.closeAllConnections(); listener.close() }
    await rm(dataDir, { recursive: true, force: true })
  })
  for (const listener of [server, model]) {
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
  }
  const serverUrl = 'http://127.0.0.1:' + server.address().port + '/mikka'
  const modelUrl = 'http://127.0.0.1:' + model.address().port + '/v1'
  const location = ['--dev', '--data-dir', dataDir]
  const binding = [...location, '--server', serverUrl, '--owner-id', ownerId]
  const launch = args => spawn(process.execPath, [entry, ...args], { cwd: dataDir, env, signal: t.signal, stdio: ['pipe', 'pipe', 'pipe'] })
  async function run(args, input = '', expected = 0) {
    const child = launch(args)
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stdin.end(input)
    const [status] = await once(child, 'exit')
    assert.equal(status, expected)
    assert.equal(output.includes(credential), false)
    return args.includes('--json') ? JSON.parse(output) : output
  }
  assert.equal((await run(['local', 'status', ...location, '--json'], '', 1)).error, 'localDaemonRequired')
  await run(['daemon', 'login', ...binding, '--registration-token-stdin'], grant)
  daemon = launch(['daemon', ...binding])
  daemon.stdout.resume()
  daemon.stderr.resume()
  const exited = once(daemon, 'exit').then(() => 'exited')
  assert.equal(await Promise.race([once(sockets, 'connection').then(() => 'online'), exited]), 'online')
  const started = await run(['local', 'start', ...location, '--model', models[0], '--model-url', modelUrl, '--json'])
  assert.deepEqual(started, { serverUrl, ownerId, deviceId, state: 'running', model: models[0] })
  assert.deepEqual(await Promise.race([finished.promise, exited]), answer)
  assert.equal(completions, 1)
  assert.equal((await run(['local', 'stop', ...location, '--json'])).state, 'stopped')
  assert.equal(configured, false)
  const { disconnectDeviceProfile } = await import(pathToFileURL(join(root, 'local-cli.js')).href)
  await disconnectDeviceProfile({ dataDir, serverUrl, ownerId })
  assert.equal(await exited, 'exited')
  assert.equal((await run(['local', 'status', ...location, '--json'], '', 1)).error, 'localDaemonRequired')
})

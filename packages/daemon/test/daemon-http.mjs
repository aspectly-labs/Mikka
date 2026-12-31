import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { WebSocketServer } from 'ws'

// The CLI and packed daemon live in separate processes. Expose one test run
// over their real transport, leaving all queue and receipt state on the link.
export async function serveDaemonRun(link, deviceId, runId, credential, mcpChecks = []) {
  const ownerId = randomUUID(), workspaceId = randomUUID(), device = '/v1/devices/' + deviceId, run = '/v1/runs/' + runId
  const server = createServer(async (req, res) => {
    function reply(value, status = 200) {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.headers.authorization !== 'Bearer ' + credential) return reply({}, 401)
    const path = new URL(req.url, origin).pathname
    const body = JSON.parse(await text(req) || '{}')
    switch (req.method + ' ' + path) {
      case 'GET /v1/devices/session': return reply({ ownerId })
      case 'POST /v1/devices/register': return reply({ ...await link.registerDevice(credential, body), workspaceId, ownerId })
      case 'GET ' + device + '/gateway': return reply({ ...await link.deviceGateway(deviceId), url: origin.replace('http:', 'ws:') + '/socket' })
      case 'POST ' + device + '/report': return reply(await link.report(deviceId, body))
      case 'GET ' + device + '/commands': return reply({ ...await link.fetchCommands(deviceId), mcpChecks })
      case 'GET ' + device + '/repos': return reply({ repos: await link.listRepos(deviceId) })
      case 'GET ' + device + '/runs': return reply({ runIds: await link.pendingRuns(deviceId) })
      case 'POST ' + device + '/runs/' + runId + '/claim': return reply(await link.claimRun(deviceId, runId))
      case 'POST ' + run + '/events': return reply(await link.appendRunChunks(runId, body))
      case 'POST ' + run + '/checkpoint': return reply(await link.checkpointRun(runId, body))
      case 'PATCH ' + run: return reply(await link.updateRun(runId, body))
      case 'POST ' + run + '/complete': return reply(await link.completeRun(runId, body))
      default: return reply({}, 404)
    }
  })
  const sockets = new WebSocketServer({ server, path: '/socket' })
  sockets.on('connection', socket => socket.on('message', data => { if (data.toString() === 'ping') socket.send('pong') }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  return { origin, close: async () => {
    for (const socket of sockets.clients) socket.terminate()
    sockets.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  } }
}

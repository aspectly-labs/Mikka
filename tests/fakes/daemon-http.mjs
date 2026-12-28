import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { bodyJson, json } from './http.mjs'

// The CLI and packed daemon live in separate processes. Expose one test run
// over their real transport, leaving all queue and receipt state on the link.
export async function serveDaemonRun(link, deviceId, runId, credential, mcpChecks = []) {
  const workspaceId = randomUUID(), device = '/v1/devices/' + deviceId, run = '/v1/runs/' + runId
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + credential) return json(res, {}, 401)
    const path = new URL(req.url, origin).pathname
    const body = await bodyJson(req)
    switch (req.method + ' ' + path) {
      case 'POST /v1/devices/register': return json(res, { ...await link.registerDevice(credential, body), workspaceId })
      case 'GET ' + device + '/gateway': return json(res, { ...await link.deviceGateway(deviceId), url: origin.replace('http:', 'ws:') + '/socket' })
      case 'POST ' + device + '/report': return json(res, await link.report(deviceId, body))
      case 'GET ' + device + '/commands': return json(res, { commands: await link.fetchCommands(deviceId, 0), mcpChecks })
      case 'GET ' + device + '/repos': return json(res, { repos: await link.listRepos(deviceId) })
      case 'GET ' + device + '/runs': return json(res, { runIds: await link.pendingRuns(deviceId) })
      case 'POST ' + device + '/runs/' + runId + '/claim': return json(res, await link.claimRun(deviceId, runId))
      case 'POST ' + run + '/events': return json(res, await link.appendRunChunks(runId, body))
      case 'POST ' + run + '/checkpoint': return json(res, await link.checkpointRun(runId, body))
      case 'PATCH ' + run: return json(res, await link.updateRun(runId, body))
      case 'POST ' + run + '/complete': return json(res, await link.completeRun(runId, body))
      default: return json(res, {}, 404)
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

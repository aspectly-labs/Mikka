import { boundedBytes } from '@mikka/protocol/bounded-json'
import { bearerMatches, deviceGatewayTicketValid } from '@mikka/protocol/device-gateway'
import { LIVE_CHANNEL, liveInvalidations } from '@mikka/protocol/live'
import { liveRevocation } from '@mikka/protocol/live-revocation'
import type { GatewayEnv } from './route'

async function readInvalidations(request: Request) {
  if (Number(request.headers.get('content-length')) > 2048) return null
  if (!request.body) return null
  try {
    const bytes = await boundedBytes(request.body, 2048)
    if (!bytes) return null
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return liveRevocation(value) ? value : liveInvalidations(value, true)
  } catch { return null }
}

/** The same binding, with a non-colliding owner/workspace name and ticket domain. */
export async function handleLiveRequest(request: Request, env: GatewayEnv): Promise<Response> {
  const match = new URL(request.url).pathname.match(/^\/v1\/live\/([^/]+)\/(socket|push)$/)
  if (!match) return new Response(null, { status: 404 })
  const channel = match[1]
  if (!LIVE_CHANNEL.test(channel)) return new Response(null, { status: 400 })
  const name = `live:${channel}`
  const secret = env.GATEWAY_PUSH_SECRET ?? ''
  if (match[2] === 'push') {
    if (request.method !== 'POST' || !bearerMatches(request.headers.get('authorization'), secret)) return new Response(null, { status: 401 })
    const events = await readInvalidations(request)
    if (!events) return new Response(null, { status: 400 })
    if (liveRevocation(events)) {
      await env.DEVICE_SESSION.getByName(name).revokeLive()
      return Response.json({ revoked: true })
    }
    await env.DEVICE_SESSION.getByName(name).notifyLive(events)
    return new Response(null, { status: 204 })
  }
  if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 426 })
  const offered = request.headers.get('sec-websocket-protocol') ?? ''
  if (!deviceGatewayTicketValid(name, offered, secret)) return new Response(null, { status: 401 })
  const protocol = offered.split(',').map(value => value.trim()).find(value => value.startsWith('mikka-ticket-'))!
  const upgrade = new Request(request)
  upgrade.headers.set('sec-websocket-protocol', protocol)
  return env.DEVICE_SESSION.getByName(name).fetch(upgrade)
}

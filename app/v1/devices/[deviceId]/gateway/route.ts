import { withOwnedDeviceRoute } from '@/lib/device-authority-route'
import { RouteResponse } from '@/lib/server-runtime/server'
import type { DeviceGatewayTicket } from '@mikka/protocol/device'
import { deviceGatewayTicket } from '@mikka/protocol/device-gateway'
import { gatewayConfig, gatewayURL } from '@/lib/builtin-gateway/config'
import { pool } from '@/lib/db'


const headers = { 'Cache-Control': 'private, no-store' }

/**
 * `GET /v1/devices/:deviceId/gateway`: the ticket for this device's session
 * socket (decision 2026-11-17-2215). The socket is the device's session: work,
 * run controls, computer reviews and Coordinator tool results are pushed over
 * it, and the device is online only while it is open. A server without a
 * gateway answers 503 `deviceGatewayRequired`: it has no devices, and there is
 * no long-poll fallback. The ticket is checked by the gateway; this route does
 * not wait. A cloud worker also learns when its token expires, so it can ask
 * for the next one an hour before (POST .../report `rotateCloudCredential`).
 */
export const GET = withOwnedDeviceRoute(async (_request, { caller, deviceId }) => {
  const config = gatewayConfig()
  if (!config) return RouteResponse.json({ error: 'device_gateway_required', code: 'deviceGatewayRequired' }, { status: 503, headers })
  const url = gatewayURL(config, `/v1/devices/${encodeURIComponent(deviceId)}/socket`)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.search = ''
  const { protocol } = deviceGatewayTicket(deviceId, config.secret)
  const ticket: DeviceGatewayTicket = { url: url.toString(), protocol }
  if (caller.scopeDeviceId === deviceId && caller.scopeWorkspaceId) {
    const { rows: [token] } = await pool.query<{ expiresAt: Date | null }>(`SELECT "expiresAt" FROM device_tokens WHERE id=$1`, [caller.tokenId])
    if (token?.expiresAt) ticket.cloudCredentialExpiresAt = token.expiresAt.toISOString()
  }
  return RouteResponse.json(ticket, { headers })
}, { cacheControl: 'private, no-store' })

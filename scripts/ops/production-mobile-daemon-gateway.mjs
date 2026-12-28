import { openDeviceGateway, DEVICE_GATEWAY_PING } from '@mikka/daemon/device-gateway'

const gateways = new Set(['wss://mikka-gateway.aspectlylabs.com', 'wss://mikka-device-gateway.orvilo-preview.workers.dev'])
const codes = new Set(['core_ticket', 'core_socket'])
const details = new Set(['shape', 'origin', 'protocol', 'expiry', 'open', 'pong', 'closed', 'error', 'cleanup'])
export class DeviceGatewayError extends Error {
  constructor(code, detail, options) {
    super(codes.has(code) ? code : 'core_socket', options)
    this.name = 'DeviceGatewayError'; this.code = this.message
    this.detail = details.has(detail) ? detail : 'shape'
  }
}
const check = (value, code, detail) => { if (!value) throw new DeviceGatewayError(code, detail) }

function ticket(value, path, now) {
  let url
  try { url = new URL(value?.url) }
  catch (cause) { throw new DeviceGatewayError('core_ticket', 'origin', { cause }) }
  check(gateways.has(url.origin) && !url.username && !url.password && !url.search && !url.hash
    && url.pathname === path, 'core_ticket', 'origin')
  const protocol = /^mikka-ticket-([0-9]+)-[a-f0-9]{64}$/.exec(value.protocol ?? '')
  check(protocol, 'core_ticket', 'protocol')
  const expiry = Number(protocol[1]) * 1000
  // The server issues five-minute tickets. Allow small cross-host clock skew;
  // this observation does not validate the signature or extend its authority.
  check(Number.isSafeInteger(expiry) && expiry > now() && expiry <= now() + 305_000, 'core_ticket', 'expiry')
  if (value.expiresAt !== undefined) check(value.expiresAt === expiry, 'core_ticket', 'expiry')
  return { url: url.href, protocol: value.protocol }
}

/** Bounded event waits, never a read/poll loop. Only closed observations survive. */
export function deviceGatewaySocket(value, { deviceId, now = Date.now, socketFactory = openDeviceGateway, timeoutMs = 20_000 }) {
  check(/^[0-9a-f-]{36}$/i.test(deviceId), 'core_ticket', 'shape')
  const target = ticket(value, '/v1/devices/' + deviceId + '/socket', now)
  let socket
  try { socket = socketFactory(target.url, target.protocol) }
  catch (cause) { throw new DeviceGatewayError('core_socket', 'open', { cause }) }
  const state = { open: false, pong: false }
  let failed
  const waiters = new Set()
  const update = () => { for (const waiter of waiters) waiter() }
  const listeners = [
    ['open', () => { state.open = true; update() }],
    ['message', event => { if (event.data === 'pong') { state.pong = true; update() } }],
    ['close', () => { failed ??= new DeviceGatewayError('core_socket', 'closed'); update() }],
    ['error', () => { failed ??= new DeviceGatewayError('core_socket', 'error'); update() }],
  ]
  for (const [name, listener] of listeners) socket.addEventListener(name, listener)
  function wait(predicate, detail) {
    return new Promise((resolve, reject) => {
      let timer
      const finish = error => { clearTimeout(timer); waiters.delete(observe); if (error) reject(error); else resolve() }
      const observe = () => { if (failed) finish(failed); else if (predicate()) finish() }
      timer = setTimeout(() => finish(new DeviceGatewayError('core_socket', detail)), timeoutMs)
      waiters.add(observe); observe()
    })
  }
  return {
    async ping() {
      await wait(() => state.open, 'open')
      const pong = wait(() => state.pong, 'pong')
      try { socket.send(DEVICE_GATEWAY_PING) }
      catch (cause) { failed = new DeviceGatewayError('core_socket', 'error', { cause }); update() }
      await pong
    },
    async close() {
      try {
        if (socket.readyState === 3) return
        await new Promise((resolve, reject) => {
          const done = () => { clearTimeout(timer); socket.removeEventListener?.('close', done); resolve() }
          const timer = setTimeout(() => { socket.removeEventListener?.('close', done); reject(new DeviceGatewayError('core_socket', 'cleanup')) }, Math.min(timeoutMs, 3_000))
          socket.addEventListener('close', done)
          try { socket.close() }
          catch (cause) { clearTimeout(timer); socket.removeEventListener?.('close', done); reject(new DeviceGatewayError('core_socket', 'cleanup', { cause })) }
        })
      } finally {
        failed ??= new DeviceGatewayError('core_socket', 'closed'); update()
        for (const [name, listener] of listeners) socket.removeEventListener?.(name, listener)
      }
    },
  }
}

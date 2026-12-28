import type { DeviceGatewaySocket } from '../src/device-gateway'

type Event = { data?: unknown; code?: number }
type EventType = 'open' | 'message' | 'close' | 'error'

export class TestSocket implements DeviceGatewaySocket {
  readyState = 0
  sent: string[] = []
  autoPong = true
  listeners = new Map<EventType, Set<(event: Event) => void>>()
  addEventListener(type: EventType, listener: (event: Event) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(listener)
  }
  removeEventListener(type: EventType, listener: (event: Event) => void) { this.listeners.get(type)?.delete(listener) }
  emit(type: EventType, event: Event = {}) {
    if (type === 'open') this.readyState = 1
    if (type === 'close') this.readyState = 3
    for (const listener of [...this.listeners.get(type) ?? []]) listener(event)
  }
  send(data: string) {
    this.sent.push(data)
    if (this.autoPong && data === 'ping') this.emit('message', { data: 'pong' })
  }
  close() { if (this.readyState !== 3) this.emit('close') }
}

import assert from 'node:assert/strict'
import test from 'node:test'
import { LiveChannel, type LiveRuntime, type LiveSocket, type LiveTicket } from './channel'
import { LIVE_KINDS } from '@mikka/protocol/live'

const selected = '8d992f67-2388-4372-92eb-410170899f61'
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }

class Socket implements LiveSocket {
  onopen: LiveSocket['onopen'] = null
  onmessage: LiveSocket['onmessage'] = null
  onclose: LiveSocket['onclose'] = null
  onerror: LiveSocket['onerror'] = null
  readyState: 0 | 1 | 2 | 3 = 0
  constructor(readonly scope: string | null) {}
  open() {
    this.readyState = 1
    if (this.onopen) Reflect.apply(this.onopen, this, [new Event('open')])
    this.message({ type: 'live_ready', version: 1, kinds: LIVE_KINDS })
  }
  message(value: unknown) { if (this.onmessage) Reflect.apply(this.onmessage, this, [{ data: typeof value === 'string' ? value : JSON.stringify(value) }]) }
  fail() { if (this.onerror) Reflect.apply(this.onerror, this, [new Event('error')]) }
  close() { this.readyState = 3; if (this.onclose) Reflect.apply(this.onclose, this, [{}]) }
  send(value: string | ArrayBufferLike | Blob | ArrayBufferView) { if (value === 'ping') this.message('pong') }
}

function fixture() {
  let now = 1_800_000_000_000, visible = true, sequence = 0, lifetime = 600_000
  let mode: 'ok' | 'null' | 'reject' = 'ok'
  const calls: { scope: string | null; signal: AbortSignal }[] = []
  const sockets: Socket[] = [], watchers = new Set<() => void>()
  const timers = new Map<number, { at: number; run: () => void }>()
  const ticket = (): LiveTicket => ({ url: 'wss://fixture.invalid/live', protocol: 'fixture', expiresAt: now + lifetime })
  const runtime = (scope: string | null): LiveRuntime => ({
    async ticket(signal) {
      calls.push({ scope, signal })
      if (mode === 'reject') throw new Error('fixture-ticket-failure')
      if (mode === 'null') return null
      return ticket()
    },
    socket() { const socket = new Socket(scope); sockets.push(socket); return socket },
    visible: () => visible,
    watchVisibility(changed) { watchers.add(changed); return () => { watchers.delete(changed) } },
    now: () => now, monotonicNow: () => now,
    later(run, milliseconds) { const id = ++sequence; timers.set(id, { at: now + milliseconds, run }); return id },
    cancel(id) { timers.delete(id as number) },
  })
  return { runtime, calls, sockets, watchers, timers,
    mode(value: typeof mode) { mode = value }, lifetime(value: number) { lifetime = value },
    visibility(value: boolean) { visible = value; for (const changed of watchers) changed() },
    async open(scope = selected) { await settle(); const socket = sockets.findLast(item => item.scope === scope && item.readyState === 0); assert.ok(socket); socket.open(); await settle(); return socket },
    async advance(milliseconds: number) {
      const end = now + milliseconds
      let steps = 0
      for (;;) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
        if (!next || next[1].at > end) break
        assert.ok(++steps < 1000, 'fixture timer cycle')
        now = next[1].at; timers.delete(next[0]); next[1].run(); await settle()
      }
      now = end; await settle()
    },
  }
}

for (const failure of ['null', 'reject'] as const) test('a failed empty preparation does not retry on timers or repeated visible events: ' + failure, async () => {
  const f = fixture(); f.mode(failure)
  const channel = new LiveChannel(f.runtime(selected)), release = channel.retain()
  await settle()
  assert.equal(f.calls.length, 1)
  assert.equal(f.timers.size, 0)
  for (let i = 0; i < 3; i++) f.visibility(true)
  await f.advance(180_000)
  assert.equal(f.calls.length, 1)
  f.mode('ok')
  const stop = channel.subscribe('workspace_settings', selected, ['settings'], () => {})
  await f.open()
  assert.equal(f.calls.length, 2)
  assert.equal(channel.keyConnected('settings'), true)
  stop(); release()
  assert.equal(f.watchers.size, 0)
})

test('an empty prepared connection expires without a renewal loop; a real subscriber can reconnect', async () => {
  const f = fixture(); f.lifetime(100)
  const channel = new LiveChannel(f.runtime(selected)), release = channel.retain(), old = await f.open()
  await f.advance(100)
  assert.equal(old.readyState, 3)
  assert.equal(f.calls.length, 1)
  assert.equal(f.timers.size, 0)
  f.visibility(true); await f.advance(180_000)
  assert.equal(f.calls.length, 1)
  const stop = channel.subscribe('workspace_settings', selected, ['settings'], () => {})
  await f.open()
  assert.equal(f.calls.length, 2)
  stop(); release()
})

test('the last real subscriber cancels its scheduled retry while a preparation remains', async () => {
  const f = fixture(), channel = new LiveChannel(f.runtime(selected)), release = channel.retain()
  const socket = await f.open(), stop = channel.subscribe('workspace_settings', selected, ['settings'], () => {})
  await f.advance(0)
  socket.fail()
  assert.ok(f.timers.size > 0)
  stop()
  await f.advance(180_000)
  assert.equal(f.calls.length, 1)
  assert.equal(f.timers.size, 0)
  f.visibility(true); await settle()
  assert.equal(f.calls.length, 1)
  release()
})

test('a hidden preparation waits for a real subscriber instead of creating an idle visibility retry', async () => {
  const f = fixture(); f.visibility(false)
  const channel = new LiveChannel(f.runtime(selected)), release = channel.retain()
  assert.equal(f.calls.length, 0)
  f.visibility(true); await settle()
  assert.equal(f.calls.length, 0)
  const stop = channel.subscribe('workspace_settings', selected, ['settings'], () => {})
  await f.open()
  assert.equal(f.calls.length, 1)
  stop(); release()
})

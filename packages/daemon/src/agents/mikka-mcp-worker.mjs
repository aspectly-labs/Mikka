// Private fork transport. The same backend serves the existing stdio entry.
// Only the parent has this IPC channel; no listener, URL or token in argv.
import { isDeepStrictEqual } from 'node:util'
import { createMikkaMcpBackend, mikkaMcpToolCatalogue } from './mikka-mcp-backend.mjs'

let binding, backend
const lifetime = new AbortController()
const assertLive = () => lifetime.signal.throwIfAborted()
const send = message => { if (process.connected) process.send(message, () => {}) }
async function bind({ profile, context }) {
  const expected = mikkaMcpToolCatalogue(profile)
  // Only stdio may discover a catalogue when an older claim omits it.
  if (context.decisionUrl && /^mkw_[A-Za-z0-9_-]{43}$/.test(context.decisionToken ?? '')
    && profile.decisionCatalogue !== undefined && context.decisionCatalogue === undefined) throw Error('MCP worker requires a prepared catalogue')
  const candidate = createMikkaMcpBackend({
    ...context,
    ...(profile.workerTools !== undefined ? { workerTools: profile.workerTools } : {}),
    ...(profile.decisionCatalogue === undefined ? { preparedOnly: true } : {}),
  }, { signal: lifetime.signal, assertLive })
  try {
    const actual = await candidate.tools()
    assertLive()
    if (!isDeepStrictEqual(actual, expected)) throw Error('MCP worker catalogue changed')
    backend = candidate
  } catch (error) {
    await candidate.close({ abort: true })
    throw error
  }
}
async function close() {
  if (lifetime.signal.aborted) return
  lifetime.abort()
  try {
    if (backend) await backend.close()
    else await binding
  } catch {
    process.exitCode = 1
  } finally {
    if (process.connected) process.disconnect()
  }
}
process.on('disconnect', close)
process.on('SIGTERM', close)
process.on('message', async message => {
  if (!message || typeof message !== 'object' || !Number.isSafeInteger(message.id) || message.id < 1) return
  const { id, operation } = message
  try {
    assertLive()
    if (operation === 'bind') {
      if (binding) throw Error('MCP worker already bound')
      binding = bind(message)
      await binding
      assertLive()
      send({ id, result: true })
    } else if (operation === 'call') {
      if (!backend || message.request?.method !== 'tools/call') throw Error('MCP worker call unavailable')
      const result = await backend.handle(message.request)
      assertLive()
      send({ id, result })
    } else throw Error('MCP worker operation unavailable')
  } catch {
    // Original tool results remain in result; transport failures never expose
    // exception messages, argv, environment or credentials.
    send({ id, error: 'mcp_worker_unavailable' })
  }
})

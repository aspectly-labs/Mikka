// Exporters register once. Request/Workflow completion flushes their in-memory
// queues through waitUntil; no exporter is awaited on the business path.
type Flush = () => Promise<unknown>
const state = globalThis as Record<symbol, Set<Flush> | undefined>
const hooks = state[Symbol.for('mikka.telemetry.flush')] ??= new Set<Flush>()

export function registerTelemetryFlush(flush: Flush): () => void {
  hooks.add(flush)
  return () => { hooks.delete(flush) }
}

export function flushTelemetry(spans: Flush) {
  return [spans, ...hooks].map(flush => Promise.resolve().then(flush))
}

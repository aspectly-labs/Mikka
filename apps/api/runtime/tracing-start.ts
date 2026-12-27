import { CompositePropagator, W3CTraceContextPropagator } from '@opentelemetry/core'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { registerInstrumentations } from '@opentelemetry/instrumentation'
import { runtimeEnv } from '@/lib/env/server'
import { traceSettings } from '@/lib/tracing/config'
import { RunContextPropagator } from '@/lib/tracing/context'
import { registerTelemetryFlush } from '@/lib/tracing/flush'
import { createLogProvider } from '@/lib/tracing/logs'
import { createPgInstrumentation, createTracerProvider, SafeExporter } from '@/lib/tracing/node'

const started = Symbol.for('mikka.tracing')

// The Node and Vercel entry wrappers must initialize tracing before any static
// import of pg, including in Workflow handlers. A Nitro plugin runs too late.
export function startBuildTracing(revision?: string): void {
  const global = globalThis as Record<symbol, ReturnType<typeof createTracerProvider> | null | undefined>
  if (global[started] !== undefined) return
  try {
    const env = runtimeEnv()
    const settings = traceSettings(revision ? { ...env, MIKKA_BUILD_REVISION: revision } : env)
    if (!settings) {
      global[started] = null
      return
    }
    // The Workflow SDK's default linked mode splits a run at each delivery.
    Object.assign(env, { WORKFLOW_TRACE_MODE: 'continuous' })
    const exporter = new SafeExporter(new OTLPTraceExporter({
      url: settings.endpoint, headers: { Authorization: `Bearer ${settings.token}` }, timeoutMillis: 5_000,
    }))
    const logs = createLogProvider(settings)
    registerTelemetryFlush(() => logs.forceFlush({ timeoutMillis: 10_000 }))
    const provider = createTracerProvider({
      exporter, sampleRate: settings.sampleRate, environment: settings.environment, version: settings.version,
      logger: logs.getLogger('mikka.run'), serverless: env.VERCEL === '1', httpClientTracing: true,
    })
    provider.register({ propagator: new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new RunContextPropagator()] }) })
    registerInstrumentations({ tracerProvider: provider, instrumentations: [createPgInstrumentation()] })
    global[started] = provider
  } catch (error) {
    console.error('Tracing did not start', error instanceof Error ? error.name : 'unknown')
  }
}

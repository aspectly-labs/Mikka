import { waitUntil } from '@vercel/functions'
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchSpanProcessor, type ReadableSpan, type SpanExporter, type SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions'
import { envExact } from '@/lib/env/server'
import { SERVICE_NAME, type TraceEnvironment } from './config'
import { sanitizeSpan } from './sanitize'
import { RouteAttributesProcessor, pgRequestHook, pgResponseHook } from './spans'
import { RetainingSpanProcessor, RunSampler } from './sampling'
import { PausedExporter, StageLogProcessor } from './logs'
import { flushTelemetry } from './flush'
import { HttpClientTracing } from './http-client'
import type { Logger } from '@opentelemetry/api-logs'

// Shared by the API bootstrap and the operational trace benchmark.

/**
 * Sanitizes every span, then exports. Never reports a failure: the batch
 * processor would log it, and a failure pauses exporting for a minute so an
 * unreachable collector costs one attempt, not one per batch.
 */
export class SafeExporter extends PausedExporter<ReadableSpan> implements SpanExporter {
  constructor(inner: SpanExporter, now: () => number = Date.now) { super(inner, sanitizeSpan, now) }
}

/**
 * On Vercel a function may freeze once its response is sent, before the batch
 * timer fires. When a request's root span ends, hand a flush to waitUntil, the
 * way PostHog's Next.js guide flushes in after(). Outside Vercel it is a no-op
 * and the batch timer exports.
 */
class FlushOnRootEnd implements SpanProcessor {
  constructor(private readonly flush: () => Promise<void>, private readonly serverless: boolean) {}
  onStart(): void {}
  onEnd(span: ReadableSpan): void {
    if (!this.serverless) return
    // Deferred jobs can outlive an ended local request. Their flush is retained too.
    if (span.parentSpanContext && !span.parentSpanContext.isRemote && !String(span.attributes['mikka.route']).startsWith('after:')) return
    waitUntil(Promise.allSettled(flushTelemetry(this.flush)))
  }
  forceFlush(): Promise<void> { return Promise.resolve() }
  shutdown(): Promise<void> { return Promise.resolve() }
}

type ProviderOptions = { exporter: SpanExporter; sampleRate: number; environment: TraceEnvironment; version?: string; logger?: Logger; serverless?: boolean; httpClientTracing?: boolean; batch?: { scheduledDelayMillis?: number } }

export function createTracerProvider({ exporter, sampleRate, environment, version, logger, serverless = envExact('VERCEL', '1'), httpClientTracing = false, batch }: ProviderOptions): NodeTracerProvider {
  const batcher = new BatchSpanProcessor(exporter, { maxQueueSize: 2048, maxExportBatchSize: 512, scheduledDelayMillis: batch?.scheduledDelayMillis ?? 5_000, exportTimeoutMillis: 10_000 })
  return new NodeTracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: SERVICE_NAME,
      ...(version ? { [ATTR_SERVICE_VERSION]: version } : {}),
      'deployment.environment': environment,
      'deployment.environment.name': environment,
    }),
    sampler: new RunSampler(sampleRate),
    // Logs see the retained span, including the effective rate after a tail
    // promotion, so APM and native Logs describe the same sampling decision.
    // The SDK batch flush drains queued spans, but not an export its timer
    // already started. Keep that transport in waitUntil as well.
    spanProcessors: [...(httpClientTracing ? [new HttpClientTracing()] : []), new RouteAttributesProcessor(), new RetainingSpanProcessor(logger ? new StageLogProcessor(logger, batcher) : batcher), new FlushOnRootEnd(() => batcher.forceFlush().finally(() => exporter.forceFlush?.()), serverless)],
  })
}

export function createPgInstrumentation(): PgInstrumentation {
  return new PgInstrumentation({
    // Never record parameter values or rewrite statements (pg_stat_statements groups on the text).
    enhancedDatabaseReporting: false,
    addSqlCommenterCommentToQueries: false,
    enableTraceContextPropagation: false,
    // Only queries inside a request or action; connection spans would double the volume.
    requireParentSpan: true,
    ignoreConnectSpans: true,
    requestHook: pgRequestHook,
    responseHook: pgResponseHook,
  })
}

import { ROOT_CONTEXT, SpanStatusCode, trace, type Context } from '@opentelemetry/api'
import { SeverityNumber, type Logger } from '@opentelemetry/api-logs'
import { ExportResultCode, type ExportResult } from '@opentelemetry/core'
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchLogRecordProcessor, LoggerProvider, type LogRecordExporter, type ReadableLogRecord } from '@opentelemetry/sdk-logs'
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base'
import { SERVICE_NAME, type TraceEnvironment } from './config'
import { sanitizeAttributes, sanitizeSpanName } from './sanitize'
import { publishDiagnosticError } from '../primitives/diagnostics'

/** After a failed export, spans and logs are dropped for this long instead of retried. */
const EXPORT_PAUSE_MS = 60_000

/** Sanitizes items before export and pauses exporting after collector failures. */
export class PausedExporter<T> {
  private pausedUntil = 0
  constructor(
    private readonly inner: { export(items: T[], done: (result: ExportResult) => void): void; shutdown(): Promise<void>; forceFlush?(): Promise<void> },
    private readonly clean: (item: T) => T,
    private readonly now: () => number = Date.now,
  ) {}
  export(items: T[], done: (result: ExportResult) => void): void {
    if (this.now() < this.pausedUntil) return done({ code: ExportResultCode.SUCCESS })
    let sanitized: T[]
    try { sanitized = items.map(this.clean) } catch { return done({ code: ExportResultCode.SUCCESS }) }
    try {
      this.inner.export(sanitized, result => {
        if (result.code !== ExportResultCode.SUCCESS) this.pausedUntil = this.now() + EXPORT_PAUSE_MS
        done({ code: ExportResultCode.SUCCESS })
      })
    } catch {
      this.pausedUntil = this.now() + EXPORT_PAUSE_MS
      done({ code: ExportResultCode.SUCCESS })
    }
  }
  async forceFlush(): Promise<void> {
    try { await this.inner.forceFlush?.() } catch { this.pausedUntil = this.now() + EXPORT_PAUSE_MS }
  }
  async shutdown(): Promise<void> {
    try { await this.inner.shutdown() } catch (error) { publishDiagnosticError('tracing.logs.shutdown', error) }
  }
}

/** Only fixed stage names and allowlisted span metadata enter PostHog Logs. */
const sanitizeLogRecord = (record: ReadableLogRecord) => Object.create(record, {
  body: { value: record.severityNumber === SeverityNumber.ERROR ? 'mikka.stage.failed' : 'mikka.stage.completed', enumerable: true },
  attributes: { value: sanitizeAttributes(record.attributes as Parameters<typeof sanitizeAttributes>[0]), enumerable: true },
}) as ReadableLogRecord

export function createLogProvider(options: { endpoint: string; token: string; environment: TraceEnvironment; version?: string; exporter?: LogRecordExporter }): LoggerProvider {
  const exporter = options.exporter ?? new OTLPLogExporter({ url: options.endpoint.replace(/\/traces$/, '/logs'), headers: { Authorization: `Bearer ${options.token}` }, timeoutMillis: 5_000 })
  return new LoggerProvider({
    resource: resourceFromAttributes({ 'service.name': SERVICE_NAME, 'deployment.environment.name': options.environment, ...(options.version ? { 'service.version': options.version } : {}) }),
    processors: [new BatchLogRecordProcessor({ exporter: new PausedExporter(exporter, sanitizeLogRecord), maxQueueSize: 2048, maxExportBatchSize: 512, scheduledDelayMillis: 5_000, exportTimeoutMillis: 10_000 })],
    logRecordLimits: { attributeCountLimit: 64, attributeValueLengthLimit: 256 },
  })
}

/** Workflow and dispatch stages plus errors; SQL/query success spans stay APM-only. */
export class StageLogProcessor implements SpanProcessor {
  constructor(private readonly logger: Logger, private readonly next?: SpanProcessor) {}
  onStart(span: Span, parent: Context): void { this.next?.onStart(span, parent) }
  onEnd(span: ReadableSpan): void {
    this.next?.onEnd(span)
    const failed = span.status.code === SpanStatusCode.ERROR
    if (!failed && !/^(?:workflow[.:]|step[.:]|dispatch[._]|cloud[._]|computer[._]|factory[._]|completion[._]|e2b[._])/.test(span.name)) return
    try {
      const [seconds, nanos] = span.duration
      this.logger.emit({
        context: trace.setSpanContext(ROOT_CONTEXT, span.spanContext()),
        timestamp: span.endTime,
        severityNumber: failed ? SeverityNumber.ERROR : SeverityNumber.INFO,
        severityText: failed ? 'ERROR' : 'INFO',
        body: failed ? 'mikka.stage.failed' : 'mikka.stage.completed',
        attributes: { ...sanitizeAttributes(span.attributes), 'mikka.stage': sanitizeSpanName(span.name), 'mikka.duration_ms': seconds * 1_000 + nanos / 1e6, 'mikka.status': failed ? 'error' : 'ok' },
      })
    } catch (error) {
      publishDiagnosticError('tracing.logs.onEnd', error)
    }
  }
  forceFlush(): Promise<void> { return this.next?.forceFlush() ?? Promise.resolve() }
  shutdown(): Promise<void> { return this.next?.shutdown() ?? Promise.resolve() }
}

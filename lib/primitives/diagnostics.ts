import { channel } from 'node:diagnostics_channel'
import { safeErrorSummary } from './cleanup'

const DIAGNOSTICS_ERROR_CHANNEL = 'mikka:diagnostics:error'

const diagnosticsErrorChannel = channel(DIAGNOSTICS_ERROR_CHANNEL)

/**
 * Publishes bounded, secret-free diagnostic/telemetry self-failure metadata to a
 * zero-I/O Node diagnostics_channel without invoking untrusted error getters or
 * writing to stderr.
 */
export function publishDiagnosticError(
  source: string,
  error: unknown,
  context?: Record<string, unknown>,
): void {
  if (!diagnosticsErrorChannel.hasSubscribers) return
  diagnosticsErrorChannel.publish({
    source,
    ...context,
    ...safeErrorSummary(error),
  })
}

/**
 * Executes a synchronous diagnostic/telemetry hook that must never throw into
 * the observed request, transport, or query path. Any failure is published to
 * the zero-I/O diagnostics_channel and `fallback` is returned.
 */
export function runDiagnosticSafely<T>(
  source: string,
  fn: () => T,
  fallback: T,
  context?: Record<string, unknown>,
): T {
  try {
    return fn()
  } catch (error) {
    publishDiagnosticError(source, error, context)
    return fallback
  }
}

import { describe, expect, it } from 'vitest'
import { validTraceparent, sanitizeTraceContext, runTraceHeaders, traceContextFromHeaders, traceAttributes } from './trace-context'

const sampledParent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
const unsampledParent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00'

describe('durable run trace context', () => {
  it.each([sampledParent, unsampledParent])('round trips only the W3C carrier %s and safe opaque identifiers', traceparent => {
    expect(validTraceparent(traceparent)).toBe(true)
    const input = { traceparent, runId: 'run_1512', taskId: 'task_1512', threadId: 'thread_1512', posthogDistinctId: 'opaque_user', sessionId: 'session_1512', prompt: 'private', authorization: 'Bearer private' }
    const clean = sanitizeTraceContext(input)!
    expect(clean).toEqual({ traceparent, runId: 'run_1512', taskId: 'task_1512', threadId: 'thread_1512', posthogDistinctId: 'opaque_user', sessionId: 'session_1512' })
    const headers = new Headers(runTraceHeaders(clean))
    expect(traceContextFromHeaders(name => headers.get(name))).toEqual(clean)
    expect(JSON.stringify(clean)).not.toContain('private')
  })

  it('ignores malformed telemetry without invalidating the run envelope', () => {
    expect(sanitizeTraceContext({ traceparent: 'invalid', runId: 'valid_id' })).toBeUndefined()
    const traceparent = sampledParent
    expect(sanitizeTraceContext({ traceparent, runId: 'sk-private', taskId: 'private@example.com', sessionId: 'x'.repeat(129) })).toEqual({ traceparent })
  })

  it('preserves an actual durable sampling rate but never accepts one from a public HTTP header', () => {
    const traceparent = sampledParent
    for (const sampleRate of [0.1, 1]) {
      const clean = sanitizeTraceContext({ traceparent, sampleRate })!
      expect(clean.sampleRate).toBe(sampleRate)
      expect(traceAttributes(clean)['mikka.trace.sample_rate']).toBe(sampleRate)
      expect(runTraceHeaders(clean)).toEqual({ traceparent })
    }
    const headers = new Headers({ traceparent, 'x-mikka-trace-samplerate': '1', 'x-mikka-trace-critical': 'true' })
    expect(traceContextFromHeaders(key => headers.get(key))).toEqual({ traceparent })
    for (const sampleRate of [0, -1, 1.1, NaN, Infinity, '0.1', null]) {
      expect(sanitizeTraceContext({ traceparent, sampleRate })).toEqual({ traceparent })
    }
  })

  it.each([
    '',
    '00-00000000000000000000000000000000-1234567890abcdef-01',
    '00-1234567890abcdef1234567890abcdef-0000000000000000-00',
    sampledParent + '-secret',
  ])('rejects malformed traceparents and zero trace or span IDs (%s)', traceparent => {
    expect(validTraceparent(traceparent)).toBe(false)
    expect(sanitizeTraceContext({ traceparent })).toBeUndefined()
  })
})

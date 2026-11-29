import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { context, propagation, ROOT_CONTEXT, SpanKind, trace, type Attributes, type AttributeValue, type Link, type Span, type SpanContext, type SpanOptions } from '@opentelemetry/api'
import { CompositePropagator, W3CTraceContextPropagator } from '@opentelemetry/core'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { RunContextPropagator } from './context'
import { createTracerProvider, SafeExporter } from './node'
import { sanitizeAttributes } from './sanitize'

test('workflow event transport survives export without the WebSocket endpoint or payload', () => {
  for (const transport of ['ws', 'http']) {
    const attributes = sanitizeAttributes({
      'workflow.events.transport': transport,
      'http.request.method': 'POST',
      'url.full': 'https://vercel-workflow.com/api/v4/runs/wrun_example/events/step_started',
      'workflow.events.ws.url': 'wss://private.invalid/events?token=private-token',
      'workflow.events.ws.req_id': 'private-request-id',
      'workflow.inputs': 'private-payload',
    })
    assert.equal(attributes['workflow.events.transport'], transport)
    assert.equal(attributes['http.request.method'], 'POST')
    assert.equal(attributes['workflow.events.ws.url'], undefined)
    assert.equal(attributes['workflow.events.ws.req_id'], undefined)
    assert.equal(attributes['workflow.inputs'], undefined)
    assert.ok(!JSON.stringify(attributes).includes('private-'))
  }
})

test('workflow event transport is a closed enum, not an arbitrary string export', () => {
  for (const value of ['secret-value', 'WS', 'ws?token=private', '', 1, true, ['ws'], undefined]) {
    assert.equal(sanitizeAttributes({ 'workflow.events.transport': value })['workflow.events.transport'], undefined)
  }
})

test('workflow correlation mode is a closed enum', () => {
  for (const value of ['continuous', 'linked']) {
    assert.deepEqual(sanitizeAttributes({ 'workflow.trace.mode': value }), { 'workflow.trace.mode': value })
  }
  for (const value of ['CONTINUOUS', 'private-mode', '', 0, true, ['linked'], undefined]) {
    assert.equal(sanitizeAttributes({ 'workflow.trace.mode': value })['workflow.trace.mode'], undefined)
  }
})

test('workflow carrier and handler reuse evidence retain only actual booleans', () => {
  for (const key of ['workflow.trace.propagated', 'workflow.route.handler_cached']) {
    for (const value of [true, false]) assert.deepEqual(sanitizeAttributes({ [key]: value }), { [key]: value })
    for (const value of ['true', 'false', '', 0, 1, ['true'], [], null, undefined]) {
      assert.equal(sanitizeAttributes({ [key]: value as AttributeValue })[key], undefined)
    }
  }
})

type Reader = {
  isAtEnd(): boolean
  readTag(): { fieldNumber: number; wireType: number }
  readVarint(): number
  readBytes(): Uint8Array
  skip(wireType: number): void
}
type Fields = Map<number, Array<Uint8Array | number>>

// Decode the real OTLP wire with the installed exporter's protobuf reader.
// This test projects only span identity, attributes and links; it does not
// replace either the application's sanitizer or its protobuf serializer.
const exporterRequire = createRequire(import.meta.resolve('@opentelemetry/exporter-trace-otlp-proto'))
const { ProtobufReader } = createRequire(exporterRequire.resolve('@opentelemetry/otlp-transformer'))('./common/protobuf/protobuf-reader.js') as {
  ProtobufReader: new (buffer: Uint8Array) => Reader
}
function fields(bytes: Uint8Array): Fields {
  const reader = new ProtobufReader(bytes), result: Fields = new Map()
  while (!reader.isAtEnd()) {
    const { fieldNumber, wireType } = reader.readTag()
    if (wireType !== 0 && wireType !== 2) { reader.skip(wireType); continue }
    const value = wireType === 0 ? reader.readVarint() : reader.readBytes()
    result.set(fieldNumber, [...(result.get(fieldNumber) ?? []), value])
  }
  return result
}
const messages = (data: Fields, tag: number) => (data.get(tag) ?? []).filter((value): value is Uint8Array => value instanceof Uint8Array)
const first = (data: Fields, tag: number) => messages(data, tag)[0] ?? new Uint8Array()
const text = (data: Fields, tag: number) => new TextDecoder().decode(first(data, tag))
const hex = (data: Fields, tag: number) => Buffer.from(first(data, tag)).toString('hex')
function attributes(data: Fields, tag: number): Attributes {
  return Object.fromEntries(messages(data, tag).map(bytes => {
    const pair = fields(bytes), value = fields(first(pair, 2))
    return [text(pair, 1), value.has(1) ? text(value, 1) : value.has(2) ? value.get(2)![0] !== 0 : undefined]
  }))
}
function decodeSpans(bytes: Uint8Array) {
  return messages(fields(bytes), 1).flatMap(resource => messages(fields(resource), 2)
    .flatMap(scope => messages(fields(scope), 2).map(value => {
      const span = fields(value)
      return { name: text(span, 5), traceId: hex(span, 1), spanId: hex(span, 2), parentSpanId: hex(span, 4), attributes: attributes(span, 9),
        links: messages(span, 13).map(value => { const link = fields(value); return { traceId: hex(link, 1), spanId: hex(link, 2), attributes: attributes(link, 4) } }) }
    })))
}

test('real SDK carrier links and closed diagnostics reach the OTLP HTTP collector without private workflow data', { timeout: 15_000 }, async t => {
  // Resolve the same locked core used by workflow/runtime. These are its real
  // carrier/link primitives, not a replacement Workflow engine or World.
  const core = createRequire(import.meta.resolve('workflow/api')).resolve('@workflow/core/runtime')
  const sdk = await import(new URL('./telemetry.js', pathToFileURL(core)).href) as {
    serializeTraceCarrier(): Promise<Record<string, string>>
    buildInvocationSpanLinks(mode: 'continuous' | 'linked', carrier: Record<string, string> | undefined): Promise<Link[] | undefined>
    withTraceContext<T>(carrier: Record<string, string> | undefined, fn: () => Promise<T>): Promise<T>
    trace<T>(name: string, options: SpanOptions, fn: (span?: Span) => Promise<T>): Promise<T>
  }
  const semantic = await import(new URL('./telemetry/semantic-conventions.js', pathToFileURL(core)).href) as {
    WorkflowTraceMode(value: 'continuous' | 'linked'): Attributes
    WorkflowTracePropagated(value: boolean): Attributes
    WorkflowRouteHandlerCached(value: boolean): Attributes
  }
  const canaries = ['PRIVATE_WORKFLOW_INPUT', 'PRIVATE_QUEUE_PAYLOAD', 'PRIVATE_LINK_ATTRIBUTE', 'PRIVATE_TRACE_MODE', 'PRIVATE_PROPAGATED_VALUE']
  const bodies: Buffer[] = [], saved: ReturnType<typeof decodeSpans> = []
  let collectorError: unknown
  const collector = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/i/v1/traces')
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const packed = Buffer.concat(chunks)
      assert.ok(packed.length < 1_000_000)
      const body = request.headers['content-encoding'] === 'gzip' ? gunzipSync(packed) : packed
      bodies.push(body); saved.push(...decodeSpans(body))
      response.writeHead(200, { 'content-type': 'application/x-protobuf' }); response.end()
    } catch (error) { collectorError = error; response.writeHead(400); response.end() }
  })
  await new Promise<void>(resolve => collector.listen(0, '127.0.0.1', resolve))
  const provider = createTracerProvider({ sampleRate: 1, environment: 'production', serverless: false,
    exporter: new SafeExporter(new OTLPTraceExporter({ url: `http://127.0.0.1:${(collector.address() as AddressInfo).port}/i/v1/traces`, timeoutMillis: 2_000 })) })
  provider.register({ propagator: new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new RunContextPropagator()] }) })
  t.after(async () => {
    await provider.shutdown()
    trace.disable(); context.disable(); propagation.disable()
    collector.closeAllConnections(); await new Promise<void>(resolve => collector.close(() => resolve()))
  })
  const cases: Array<{ mode: 'continuous' | 'linked'; carrier: boolean; cached: boolean }> = [
    { mode: 'continuous', carrier: true, cached: false },
    { mode: 'linked', carrier: true, cached: true },
    { mode: 'linked', carrier: false, cached: false },
  ]
  for (const scenario of cases) {
    let carrier: Record<string, string> | undefined, origin: SpanContext | undefined, delivery: SpanContext | undefined, execution: SpanContext | undefined
    if (scenario.carrier) await context.with(ROOT_CONTEXT, () => sdk.trace('workflow.start', {}, async span => {
      assert.ok(span); origin = span.spanContext(); carrier = await sdk.serializeTraceCarrier()
      assert.ok(carrier.traceparent)
    }))
    await context.with(ROOT_CONTEXT, () => sdk.trace('workflow.route.flow', { kind: SpanKind.SERVER,
      attributes: semantic.WorkflowRouteHandlerCached(scenario.cached) }, async span => {
      assert.ok(span); delivery = span.spanContext()
      const links = await sdk.buildInvocationSpanLinks(scenario.mode, carrier)
      await sdk.withTraceContext(scenario.mode === 'continuous' ? carrier : undefined, () => sdk.trace('workflow.execute', {
        kind: SpanKind.CONSUMER, links: links?.map(link => ({ ...link, attributes: { 'workflow.private': canaries[2] } })),
      }, async run => {
        assert.ok(run); execution = run.spanContext()
        run.setAttributes({ ...semantic.WorkflowTraceMode(scenario.mode), ...semantic.WorkflowTracePropagated(Boolean(carrier)),
          'workflow.inputs': canaries[0], 'workflow.queue.payload': canaries[1], 'workflow.arbitrary': canaries[0],
          'workflow.route.invocation_count': 123, 'workflow.route.entrypoint_age_ms': 456 })
      }))
    }))
    await provider.forceFlush()
    assert.equal(collectorError, undefined)
    const route = saved.find(span => span.spanId === delivery?.spanId)
    const run = saved.find(span => span.spanId === execution?.spanId)
    assert.ok(route && run)
    assert.equal(route.attributes['workflow.route.handler_cached'], scenario.cached)
    assert.equal(run.attributes['workflow.trace.mode'], scenario.mode)
    assert.equal(run.attributes['workflow.trace.propagated'], scenario.carrier)
    const parent = scenario.mode === 'continuous' ? origin! : delivery!
    assert.equal(run.traceId, parent.traceId)
    assert.equal(run.parentSpanId, parent.spanId)
    const linked = scenario.mode === 'continuous' ? delivery : origin
    assert.deepEqual(run.links, linked ? [{ traceId: linked.traceId, spanId: linked.spanId, attributes: {} }] : [])
    for (const key of ['workflow.inputs', 'workflow.queue.payload', 'workflow.arbitrary', 'workflow.route.invocation_count', 'workflow.route.entrypoint_age_ms']) {
      assert.equal(run.attributes[key], undefined)
    }
  }
  await sdk.trace('workflow.execute', { attributes: {
    'workflow.trace.mode': canaries[3], 'workflow.trace.propagated': canaries[4], 'workflow.route.handler_cached': 1,
  } }, async () => {})
  await provider.forceFlush()
  assert.equal(collectorError, undefined)
  assert.equal(saved.length, 9, 'two origins, three delivery/execution pairs and one invalid-value span')
  const wire = Buffer.concat(bodies)
  for (const canary of canaries) assert.equal(wire.includes(canary), false)
  for (const key of ['workflow.inputs', 'workflow.queue.payload', 'workflow.arbitrary', 'workflow.private', 'workflow.route.invocation_count', 'workflow.route.entrypoint_age_ms']) {
    assert.equal(wire.includes(key), false)
  }
})

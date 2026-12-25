import {
  HOSTED_API_FLOOR,
  HOSTED_API_VERSION,
  HOSTED_API_VERSION_HEADER,
} from '@mikka/protocol/version'
import type { ZodType } from 'zod'
import { isMikkaErrorContract, type MikkaErrorContract } from './error-contract'

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SAFE_PARAM_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/
const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7e]{1,255}$/
const DEPRECATION_HEADER = 'Deprecation' as const
const MIKKA_DEPRECATED_HEADER = 'X-Mikka-Deprecated' as const
const SUNSET_HEADER = 'Sunset' as const

const INTERNAL_ERROR_CONTRACT: MikkaErrorContract = {
  code: 'INTERNAL_ERROR',
  category: 'internal',
  httpStatus: 500,
  retryable: false,
  primaryAction: { kind: 'none' },
}

const REPLAY_BODY_PROPS = new Set<PropertyKey>([
  'body',
  'bodyUsed',
  'arrayBuffer',
  'blob',
  'bytes',
  'formData',
  'json',
  'text',
  'clone',
])

const SESSION_AUTH_SET = new Set<string>(['session', 'mobile-or-session', 'human-session-only'])
const IDEMPOTENCY_POLICY_SET = new Set<string>(['required', 'optional'])

export function parseIdempotencyKeyHeader(
  raw: string | null,
): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === null) return { ok: true, value: undefined }
  if (raw.length < 1 || raw.length > 255 || raw.trim().length === 0 || !IDEMPOTENCY_KEY_PATTERN.test(raw)) {
    return { ok: false }
  }
  return { ok: true, value: raw }
}

function hasHeaderControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function parseIsoCalendarSunsetDate(sunset: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(sunset)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const date = new Date(Date.UTC(year, month - 1, day, 0, 0, 0))
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    return null
  }
  return date
}

export function attachStripeResponseHeaders(
  response: Response,
  meta: {
    requestId: string
    idempotencyKey?: string
    deprecated?: Readonly<{ id: string; sunset: string }>
    headers: {
      requestIdHeader: string
      apiVersionHeader: string
      apiFloorHeader: string
      idempotencyKeyHeader: string
    }
  },
): Response {
  const apply = (headers: Headers) => {
    if (!headers.has(meta.headers.requestIdHeader)) {
      headers.set(meta.headers.requestIdHeader, meta.requestId)
    }
    if (!headers.has(HOSTED_API_VERSION_HEADER)) {
      headers.set(meta.headers.apiVersionHeader, String(HOSTED_API_VERSION))
    }
    if (!headers.has(meta.headers.apiFloorHeader)) {
      headers.set(meta.headers.apiFloorHeader, String(HOSTED_API_FLOOR))
    }
    if (meta.idempotencyKey && !headers.has(meta.headers.idempotencyKeyHeader)) {
      headers.set(meta.headers.idempotencyKeyHeader, meta.idempotencyKey)
    }
    if (meta.deprecated) {
      const sunsetDate = parseIsoCalendarSunsetDate(meta.deprecated.sunset)
      if (!headers.has(DEPRECATION_HEADER)) headers.set(DEPRECATION_HEADER, 'true')
      if (!headers.has(MIKKA_DEPRECATED_HEADER)) headers.set(MIKKA_DEPRECATED_HEADER, meta.deprecated.id)
      if (!headers.has(SUNSET_HEADER)) {
        headers.set(SUNSET_HEADER, sunsetDate ? sunsetDate.toUTCString() : meta.deprecated.sunset)
      }
    }
  }
  try {
    apply(response.headers)
    return response
  } catch {
    const headers = new Headers(response.headers)
    apply(headers)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}

export function buildRouteErrorResponse(
  contract: MikkaErrorContract,
  options: { requestId?: string; param?: string; headers?: HeadersInit },
  config: {
    defaultHeaders: HeadersInit
    requestIdHeader: string
    apiVersionHeader: string
    apiFloorHeader: string
  },
): Response {
  const safeContract = isMikkaErrorContract(contract) ? contract : INTERNAL_ERROR_CONTRACT
  const headers = new Headers(config.defaultHeaders)
  if (options.headers) {
    new Headers(options.headers).forEach((value, key) => {
      headers.set(key, value)
    })
  }
  const rawReqId = typeof options.requestId === 'string' ? options.requestId.trim() : ''
  const safeRequestId = rawReqId
    ? (REQUEST_ID_PATTERN.test(rawReqId) ? rawReqId : `req_${globalThis.crypto.randomUUID()}`)
    : undefined
  if (safeRequestId && !headers.has(config.requestIdHeader)) {
    headers.set(config.requestIdHeader, safeRequestId)
  }
  if (!headers.has(HOSTED_API_VERSION_HEADER)) {
    headers.set(config.apiVersionHeader, String(HOSTED_API_VERSION))
  }
  if (!headers.has(config.apiFloorHeader)) {
    headers.set(config.apiFloorHeader, String(HOSTED_API_FLOOR))
  }
  const rawParam = typeof options.param === 'string' ? options.param.trim() : ''
  const param = rawParam && SAFE_PARAM_PATTERN.test(rawParam) ? rawParam : undefined
  return Response.json(
    {
      error: {
        ...safeContract,
        ...(safeRequestId ? { requestId: safeRequestId } : {}),
        ...(param ? { param } : {}),
      },
    },
    { status: safeContract.httpStatus, headers },
  )
}

async function readBoundedBodyBytes(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer> | null } | { ok: false; reason: 'too_large' | 'read_error' }> {
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    const parsedLength = Number(contentLength)
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return { ok: false, reason: 'too_large' }
    }
  }
  if (!request.body) return { ok: true, bytes: null }
  if (request.bodyUsed || request.body.locked) {
    return { ok: false, reason: 'read_error' }
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    reader = request.body.getReader()
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > maxBytes) {
        // boundary-fallback: canceling an oversized request body stream may reject if already closed by peer
        await reader.cancel().catch(() => {})
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(chunk.value)
    }
    const merged = new Uint8Array(new ArrayBuffer(total))
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { ok: true, bytes: merged }
  } catch {
    return { ok: false, reason: 'read_error' }
  } finally {
    try {
      reader?.releaseLock()
    } catch {
      // boundary-fallback: reader lock may already be released after stream cancellation or read error
    }
  }
}

/**
 * Replays verified raw bytes for routes that set `maxBodyBytes` without `bodySchema`,
 * preserving subclass properties (e.g. `AppRequest.parsedUrl`, `AppRequest.cookies`).
 */
function wrapReplayedRequest(request: Request, bytes: Uint8Array<ArrayBuffer>): Request {
  const replay = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: bytes,
  })
  if (Object.getPrototypeOf(request) === Request.prototype && Object.keys(request).length === 0) {
    return replay
  }
  return new Proxy(request, {
    get(target, prop) {
      if (REPLAY_BODY_PROPS.has(prop)) {
        const value = Reflect.get(replay, prop, replay)
        return typeof value === 'function' ? value.bind(replay) : value
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export async function enforceStripeBodyGuards<TBody>(input: {
  request: Request
  requestId: string
  bodySchema?: ZodType<TBody>
  maxBodyBytes?: number
  defaultMaxBodyBytes: number
  routeError: (contract: MikkaErrorContract, options?: { requestId?: string; param?: string }) => Response
  validationErrorContract: MikkaErrorContract
  payloadTooLargeContract: MikkaErrorContract
}): Promise<
  | { ok: true; request: Request; body: TBody }
  | { ok: false; response: Response }
> {
  if (input.bodySchema === undefined && input.maxBodyBytes === undefined) {
    return { ok: true, request: input.request, body: undefined as TBody }
  }
  const maxBytes = input.maxBodyBytes ?? input.defaultMaxBodyBytes
  const rawRead = await readBoundedBodyBytes(input.request, maxBytes)
  if (!rawRead.ok) {
    return {
      ok: false,
      response: rawRead.reason === 'too_large'
        ? input.routeError(input.payloadTooLargeContract, { requestId: input.requestId, param: 'body' })
        : input.routeError(input.validationErrorContract, { requestId: input.requestId, param: 'body' }),
    }
  }
  if (input.bodySchema !== undefined) {
    if (!rawRead.bytes || rawRead.bytes.byteLength === 0) {
      return {
        ok: false,
        response: input.routeError(input.validationErrorContract, { requestId: input.requestId, param: 'body' }),
      }
    }
    let jsonPayload: unknown
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(rawRead.bytes)
      jsonPayload = JSON.parse(decoded)
    } catch {
      return {
        ok: false,
        response: input.routeError(input.validationErrorContract, { requestId: input.requestId, param: 'body' }),
      }
    }
    const parsed = input.bodySchema.safeParse(jsonPayload)
    if (!parsed.success) {
      const issuePath = parsed.error.issues[0]?.path?.map(String).join('.') ?? ''
      const param = issuePath && SAFE_PARAM_PATTERN.test(issuePath) ? issuePath : 'body'
      return {
        ok: false,
        response: input.routeError(input.validationErrorContract, { requestId: input.requestId, param }),
      }
    }
    return { ok: true, request: input.request, body: parsed.data }
  }
  const forwardedRequest = rawRead.bytes !== null ? wrapReplayedRequest(input.request, rawRead.bytes) : input.request
  return { ok: true, request: forwardedRequest, body: undefined as TBody }
}

export function validateRouteSpec(
  spec: {
    auth: string
    origin: string
    workspace: string
    verifyWebhook?: unknown
    idempotency?: unknown
    maxBodyBytes?: unknown
    bodySchema?: unknown
    deprecated?: unknown
  },
  sets: {
    authModes: ReadonlySet<string>
    originPolicies: ReadonlySet<string>
    workspacePolicies: ReadonlySet<string>
  },
): void {
  if (!sets.authModes.has(spec.auth)) {
    throw new TypeError(`defineRoute: invalid auth mode "${String(spec.auth)}"`)
  }
  if (!sets.originPolicies.has(spec.origin)) {
    throw new TypeError(`defineRoute: invalid origin policy "${String(spec.origin)}"`)
  }
  if (!sets.workspacePolicies.has(spec.workspace)) {
    throw new TypeError(`defineRoute: invalid workspace policy "${String(spec.workspace)}"`)
  }
  if (!SESSION_AUTH_SET.has(spec.auth) && spec.workspace !== 'none') {
    throw new TypeError(
      `defineRoute: auth "${spec.auth}" requires workspace "none" (got "${spec.workspace}")`,
    )
  }
  if (spec.auth === 'webhook-signature' && typeof spec.verifyWebhook !== 'function') {
    throw new TypeError('defineRoute: auth "webhook-signature" requires a verifyWebhook function')
  }
  if (spec.idempotency !== undefined && (typeof spec.idempotency !== 'string' || !IDEMPOTENCY_POLICY_SET.has(spec.idempotency))) {
    throw new TypeError(`defineRoute: invalid idempotency policy "${String(spec.idempotency)}"`)
  }
  if (spec.maxBodyBytes !== undefined && (typeof spec.maxBodyBytes !== 'number' || !Number.isSafeInteger(spec.maxBodyBytes) || spec.maxBodyBytes <= 0)) {
    throw new TypeError(`defineRoute: maxBodyBytes must be a positive safe integer (got "${String(spec.maxBodyBytes)}")`)
  }
  if (
    spec.bodySchema !== undefined
    && (typeof spec.bodySchema !== 'object' || spec.bodySchema === null || typeof (spec.bodySchema as { safeParse?: unknown }).safeParse !== 'function')
  ) {
    throw new TypeError('defineRoute: bodySchema must be a Zod schema exposing safeParse()')
  }
  if (spec.deprecated !== undefined) {
    const dep = spec.deprecated as { id?: unknown; sunset?: unknown } | null
    if (
      typeof dep !== 'object'
      || dep === null
      || typeof dep.id !== 'string'
      || dep.id.trim().length === 0
      || hasHeaderControlChars(dep.id)
      || typeof dep.sunset !== 'string'
      || parseIsoCalendarSunsetDate(dep.sunset) === null
    ) {
      throw new TypeError('defineRoute: deprecated must specify a valid non-empty id and YYYY-MM-DD calendar sunset date')
    }
  }
}

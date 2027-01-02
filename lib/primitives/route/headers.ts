import { HOSTED_API_VERSION_HEADER } from '@mikka/protocol/version'
import { isMikkaErrorContract, type MikkaErrorContract } from '../error-contract'

export type RouteDeprecationPolicy = Readonly<{ id: string; sunset: string }>

export type RouteErrorOptions = {
  requestId?: string
  param?: string
  headers?: HeadersInit
}

export type StripeHeaderConfig = Readonly<{
  requestIdHeader: string
  apiVersionHeader: string
  apiFloorHeader: string
  idempotencyKeyHeader: string
  apiVersion: string
  apiFloor: string
  generateRequestId: () => string
}>

export const NO_STORE_PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store' } as const
export const NO_STORE_PUBLIC_HEADERS = { 'Cache-Control': 'no-store' } as const

const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
export const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7e]{1,255}$/
const SAFE_PARAM_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/

const INTERNAL_ERROR_CONTRACT: MikkaErrorContract = {
  code: 'INTERNAL_ERROR',
  category: 'internal',
  httpStatus: 500,
  retryable: false,
  primaryAction: { kind: 'none' },
}

export function routeJson(
  body: unknown,
  status = 200,
  headers: HeadersInit = NO_STORE_PRIVATE_HEADERS,
): Response {
  return Response.json(body, { status, headers })
}

export function sanitizeParam(raw: unknown): string | undefined {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  return trimmed && SAFE_PARAM_PATTERN.test(trimmed) ? trimmed : undefined
}

export function resolveRequestId(request: Request, config: StripeHeaderConfig): string {
  const incoming = request.headers.get(config.requestIdHeader)?.trim()
  return incoming && REQUEST_ID_PATTERN.test(incoming) ? incoming : config.generateRequestId()
}

export function hasHeaderControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function parseIsoCalendarSunsetDate(sunset: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(sunset)
  if (!match) return null
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(Date.UTC(year, month - 1, day, 0, 0, 0))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date
    : null
}

function applyStandardHeaders(
  headers: Headers,
  config: StripeHeaderConfig,
  meta: { requestId?: string; idempotencyKey?: string; deprecated?: RouteDeprecationPolicy },
): void {
  if (meta.requestId && !headers.has(config.requestIdHeader)) {
    headers.set(config.requestIdHeader, meta.requestId)
  }
  if (!headers.has(HOSTED_API_VERSION_HEADER)) {
    headers.set(config.apiVersionHeader, config.apiVersion)
  }
  if (!headers.has(config.apiFloorHeader)) {
    headers.set(config.apiFloorHeader, config.apiFloor)
  }
  if (meta.idempotencyKey && !headers.has(config.idempotencyKeyHeader)) {
    headers.set(config.idempotencyKeyHeader, meta.idempotencyKey)
  }
  if (meta.deprecated) {
    const sunsetDate = parseIsoCalendarSunsetDate(meta.deprecated.sunset)
    if (!headers.has('Deprecation')) headers.set('Deprecation', 'true')
    if (!headers.has('X-Mikka-Deprecated')) headers.set('X-Mikka-Deprecated', meta.deprecated.id)
    if (!headers.has('Sunset')) {
      headers.set('Sunset', sunsetDate ? sunsetDate.toUTCString() : meta.deprecated.sunset)
    }
  }
}

export function buildRouteError(
  contract: MikkaErrorContract,
  options: RouteErrorOptions,
  config: StripeHeaderConfig,
): Response {
  const safeContract = isMikkaErrorContract(contract) ? contract : INTERNAL_ERROR_CONTRACT
  const headers = new Headers(NO_STORE_PRIVATE_HEADERS)
  if (options.headers) {
    new Headers(options.headers).forEach((value, key) => {
      headers.set(key, value)
    })
  }
  const rawReqId = typeof options.requestId === 'string' ? options.requestId.trim() : ''
  const safeRequestId = rawReqId
    ? (REQUEST_ID_PATTERN.test(rawReqId) ? rawReqId : config.generateRequestId())
    : undefined
  applyStandardHeaders(headers, config, { requestId: safeRequestId })
  const param = sanitizeParam(options.param)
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

export function attachStripeResponseHeaders(
  response: Response,
  config: StripeHeaderConfig,
  meta: { requestId: string; idempotencyKey?: string; deprecated?: RouteDeprecationPolicy },
): Response {
  try {
    applyStandardHeaders(response.headers, config, meta)
    return response
  } catch {
    const headers = new Headers(response.headers)
    applyStandardHeaders(headers, config, meta)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}

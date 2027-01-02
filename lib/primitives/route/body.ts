import { boundedBytes } from '@mikka/protocol/bounded-json'
import type { ZodType } from 'zod'
import { ACTION_ERROR_CODES } from '@/lib/action-result'
import type { WorkspaceError } from '@/lib/workspace-error'
import { routeJson, sanitizeParam } from './headers'

const ACTION_ERROR_CODE_SET = new Set<string>(ACTION_ERROR_CODES)
const FORBIDDEN_WORKSPACE_CODES = new Set<string>([
  'workspaceAccessDenied',
  'workspaceMembershipSuspended',
  'taskWorkspaceTransferDenied',
  'scheduleWorkspaceAccessDenied',
  'teamIssueAccessDenied',
])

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

export async function readBoundedBodyBytes(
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
  try {
    const bytes = await boundedBytes(request.body, maxBytes)
    return bytes ? { ok: true, bytes } : { ok: false, reason: 'too_large' }
  } catch {
    return { ok: false, reason: 'read_error' }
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
      const source = REPLAY_BODY_PROPS.has(prop) ? replay : target
      const value = Reflect.get(source, prop, source)
      return typeof value === 'function' ? value.bind(source) : value
    },
  })
}

export async function parseRouteBody<TBody>(
  request: Request,
  spec: { bodySchema?: ZodType<TBody>; maxBodyBytes?: number },
  options: {
    defaultMaxBodyBytes: number
    onError: (reason: 'too_large' | 'validation', param: string) => Response
  },
): Promise<Response | { request: Request; body: TBody }> {
  if (spec.bodySchema === undefined && spec.maxBodyBytes === undefined) {
    return { request, body: undefined as TBody }
  }
  const rawRead = await readBoundedBodyBytes(request, spec.maxBodyBytes ?? options.defaultMaxBodyBytes)
  if (!rawRead.ok) {
    return options.onError(rawRead.reason === 'too_large' ? 'too_large' : 'validation', 'body')
  }
  if (spec.bodySchema === undefined) {
    return { request: rawRead.bytes !== null ? wrapReplayedRequest(request, rawRead.bytes) : request, body: undefined as TBody }
  }
  if (!rawRead.bytes || rawRead.bytes.byteLength === 0) {
    return options.onError('validation', 'body')
  }
  let jsonPayload: unknown
  try {
    jsonPayload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawRead.bytes))
  } catch {
    return options.onError('validation', 'body')
  }
  const parsed = spec.bodySchema.safeParse(jsonPayload)
  if (!parsed.success) {
    const param = sanitizeParam(parsed.error.issues[0]?.path?.map(String).join('.')) ?? 'body'
    return options.onError('validation', param)
  }
  return { request, body: parsed.data }
}

/**
 * Converts a `WorkspaceError` into a canonical 403/409 JSON response without echoing untrusted error text.
 * @public
 */
export function workspaceErrorResponse(error: WorkspaceError): Response {
  const knownCode = ACTION_ERROR_CODE_SET.has(error.code) ? error.code : null
  if (FORBIDDEN_WORKSPACE_CODES.has(error.code)) {
    return routeJson({ error: knownCode ?? 'workspaceAccessDenied' }, 403)
  }
  if (error.code === 'billingAutoRechargeUnavailable') {
    return routeJson(
      {
        error: 'billingAutoRechargeUnavailable',
        state: 'provider_unsupported',
        provider: 'stripe_managed_payments',
      },
      409,
    )
  }
  return routeJson({ error: knownCode ?? 'generic' }, 409)
}

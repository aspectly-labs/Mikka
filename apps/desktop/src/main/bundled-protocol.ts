import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import type { Session } from 'electron'
import { desktopRouteTemplate, DRIVE_BLOB_UPLOAD, forwardableApiPath, normalizedRendererPath, RENDERER_CSP, RENDERER_ORIGIN, RENDERER_URL } from './bundled-policy'
import { DRIVE_MAX_FILE_BYTES } from '../../../../lib/drive/contract'
import type { BundledAuth } from './bundled-auth'
import { DESKTOP_SESSION_ACTIVE_HEADER } from '@mikka/protocol/version'

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.mp4': 'video/mp4', '.webm': 'video/webm',
}
const REQUEST_HEADERS = new Set(['accept', 'content-type', 'range', 'if-none-match', 'if-modified-since', 'x-mikka-submission-id', 'idempotency-key'])
// Approval reads use these public headers to bind the result to the current
// viewer and conservatively anchor expiry. Session/cache credentials stay private.
const RESPONSE_HEADERS = new Set(['content-type', 'content-disposition', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'x-mikka-viewer', 'x-mikka-observed-at', 'x-request-id', DESKTOP_SESSION_ACTIVE_HEADER, 'retry-after', 'x-eve-session-id', 'x-eve-stream-format', 'x-eve-stream-version', 'x-eve-stream-tail-index', 'x-eve-observation-key'])
const MAX_UPLOAD = 32 * 1024 * 1024
/** Artifact HTML runs as an opaque sandbox, even if opened as a top-level page. */
export const PROXIED_HTML_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: https:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors mikka://app"
/**
 * Every other proxied response is an opaque sandbox with no scripts: an SVG,
 * XML or untyped file opened as a document must not run in the app's origin,
 * where the renderer CSP's script-src 'self' would allow another /api/ file.
 */
export const PROXIED_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob: https:; media-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors mikka://app"

function localHeaders(type?: string): Headers {
  return new Headers({ 'content-security-policy': RENDERER_CSP, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...(type ? { 'content-type': type } : {}) })
}
function failure(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), { status, headers: localHeaders('application/json') })
}

async function boundedRequestBody(request: Request, driveUpload: boolean): Promise<ArrayBuffer | Blob | undefined> {
  if (request.method === 'GET' || request.method === 'HEAD' || !request.body) return undefined
  const limit = driveUpload ? DRIVE_MAX_FILE_BYTES : MAX_UPLOAD
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) throw new Error('upload_too_large')
  const reader = request.body.getReader()
  // Keep large uploads as immutable Blob parts; fetch can read them without
  // flattening the whole file into a second contiguous buffer in the main process.
  const chunks: Uint8Array[] = []
  const fileParts: Blob[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > limit) { await reader.cancel(); throw new Error('upload_too_large') }
      if (driveUpload) fileParts.push(new Blob([value]))
      else chunks.push(value)
    }
  } finally { reader.releaseLock() }
  if (driveUpload) return new Blob(fileParts)
  const result = new Uint8Array(bytes)
  let offset = 0
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength }
  return result.buffer
}

const FORWARDED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * The bearer token and signed session cache stay in main. Some server answers
 * can echo them (Better Auth's session reads include `session.token`), so
 * every body passes through this check: bytes go on as they arrive, except a
 * tail that could still be the start of a credential, and a body that carries
 * one is cut off. Nothing here depends on which route answered.
 */
function withholdCredentials<T extends Uint8Array>(body: ReadableStream<T>, credentials: readonly string[], found: () => void): ReadableStream<T> {
  const secrets = credentials.map(value => Buffer.from(value))
  if (!secrets.length) return body
  let held: Buffer = Buffer.alloc(0)
  const pending = (data: Buffer) => {
    let keep = 0
    for (const secret of secrets) {
      for (let length = Math.min(secret.length - 1, data.length); length > keep; length--) {
        if (data.subarray(data.length - length).equals(secret.subarray(0, length))) { keep = length; break }
      }
    }
    return keep
  }
  return body.pipeThrough(new TransformStream<T, T>({
    transform(chunk, controller) {
      const data = Buffer.concat([held, chunk])
      if (secrets.some(secret => data.includes(secret))) { found(); controller.error(new Error('desktop_credential_withheld')); return }
      const keep = pending(data)
      if (data.length > keep) controller.enqueue(new Uint8Array(data.subarray(0, data.length - keep)) as T)
      held = Buffer.from(data.subarray(data.length - keep))
    },
    flush(controller) { if (held.length) controller.enqueue(new Uint8Array(held) as T) },
  }))
}

/** A renderer API call that failed, by route template and code; telemetry.ts reports it. */
export type ApiFailure = { route: string; method: string; status: number; code?: string }
/** Server answers worth a report: an outage, or a route or method the server does not have. */
const REPORTED_STATUS = (status: number) => status >= 500 || status === 403 || status === 404 || status === 405

/** Electron's protocol.handle creates a Request whose signal never fires on
 * renderer cancellation. Keep the native request ID in main so a cancelled
 * response, including a filtered Eve stream, releases its backend socket. */
export function registerBundledProtocol(renderer: Session, serve: ReturnType<typeof bundledProtocol>) {
  const filter = { urls: [`${RENDERER_URL}/api/*`] }
  const header = 'x-mikka-native-request-id'
  const pending = new Map<number, AbortController>()
  renderer.webRequest.onBeforeSendHeaders(filter, ({ id, requestHeaders }, done) => {
    // Only Chromium assigns the ID. The API header allowlist keeps it local.
    for (const name of Object.keys(requestHeaders)) if (name.toLowerCase() === header) delete requestHeaders[name]
    requestHeaders[header] = String(id)
    pending.set(id, new AbortController())
    done({ requestHeaders })
  })
  renderer.webRequest.onErrorOccurred(filter, ({ id }) => {
    pending.get(id)?.abort()
    pending.delete(id)
  })
  renderer.webRequest.onCompleted(filter, ({ id }) => pending.delete(id))
  renderer.protocol.handle('mikka', request => {
    const id = request.headers.get(header)
    if (id === null) return serve(request)
    // A cancellation can reach webRequest before the protocol handler starts.
    return serve(request, pending.get(Number(id))?.signal ?? AbortSignal.abort())
  })
}

/** Streaming response bodies remain streaming. Only known request/response headers
 * cross the boundary; cookies, auth, redirects and remote policy headers do not. */
export function bundledProtocol(root: string, auth: Pick<BundledAuth, 'request'> & Partial<Pick<BundledAuth, 'scope' | 'credentials'>>, reportFailure: (failure: ApiFailure) => void = () => {}): (request: Request, signal?: AbortSignal) => Promise<Response> {
  const base = resolve(root)
  return async (request, signal = request.signal) => {
    let url: URL
    try { url = new URL(request.url) } catch { return failure(400, 'invalid_url') }
    if (`${url.protocol}//${url.host}` !== RENDERER_ORIGIN || url.username || url.password) return failure(403, 'untrusted_origin')
    // Shared workspace switching intentionally assigns '/'; mirror the web
    // deployment's exact root redirect without exposing an out-of-base page.
    if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) return new Response(null, { status: 302, headers: { location: `${RENDERER_ORIGIN}/mikka${url.search}`, 'cache-control': 'no-store' } })
    const path = normalizedRendererPath(url.pathname)
    if (path === null) return failure(400, 'invalid_path')
    if (path.startsWith('/api/')) {
      // Any API path, to the current account's own server and nowhere else
      // (BundledAuth checks the target origin): the server authorizes the person.
      const route = desktopRouteTemplate(path) ?? 'unmatched'
      const refuse = (status: number, code: string) => {
        try { reportFailure({ route, method: request.method, status, code }) } catch { /* Reporting never changes the answer. */ }
        return failure(status, code)
      }
      const origin = request.headers.get('origin')
      // Electron supplies the actual initiator separately and strips an opaque
      // Origin header while constructing Request. Check both so sandboxed
      // artifact frames and external BrowserPane frames cannot borrow main auth.
      const initiator = (request as Request & { initiatorOrigin?: string }).initiatorOrigin
      if ((initiator !== undefined && initiator !== RENDERER_ORIGIN) || (origin && origin !== RENDERER_ORIGIN) || request.headers.get('sec-fetch-site') === 'cross-site') return refuse(403, 'untrusted_origin')
      if (!forwardableApiPath(path)) return refuse(400, 'invalid_path')
      if (!FORWARDED_METHODS.has(request.method)) return refuse(405, 'method_not_allowed')
      const driveUpload = DRIVE_BLOB_UPLOAD.test(path)
      try {
        const headers = new Headers()
        request.headers.forEach((value, key) => { if (REQUEST_HEADERS.has(key)) headers.set(key, value) })
        const locale = request.headers.get('x-mikka-locale')
        if (locale === 'en' || locale === 'zh-CN') headers.set('x-mikka-locale', locale)
        const body = await boundedRequestBody(request, driveUpload)
        const response = await auth.request(`${path}${url.search}`, { method: request.method, headers, body, signal })
        if (response.status >= 300 && response.status < 400 && response.status !== 304) return refuse(502, 'desktop_redirect_denied')
        if (REPORTED_STATUS(response.status)) {
          try { reportFailure({ route, method: request.method, status: response.status }) } catch { /* Reporting never changes the answer. */ }
        }
        const credentials = auth.credentials?.() ?? []
        const output = localHeaders()
        response.headers.forEach((value, key) => { if (RESPONSE_HEADERS.has(key)) output.set(key, value) })
        const forwardedValues: string[] = []
        output.forEach(value => { forwardedValues.push(value) })
        if (forwardedValues.some(value => credentials.some(credential => value.includes(credential)))) {
          await response.body?.cancel().catch(() => {})
          return refuse(502, 'desktop_credential_withheld')
        }
        output.set('content-security-policy', response.headers.get('content-type')?.toLowerCase().includes('text/html') ? PROXIED_HTML_CSP : PROXIED_CSP)
        let stream = response.body
        if (stream && auth.scope && (response.headers.get('content-type')?.includes('text/event-stream') || response.headers.get('content-type')?.includes('application/x-ndjson'))) {
          const scope = auth.scope()
          const reader = stream.getReader()
          stream = new ReadableStream({
            async pull(controller) {
              if (scope !== auth.scope?.()) { await reader.cancel(); controller.close(); return }
              const item = await reader.read()
              if (scope !== auth.scope?.()) { await reader.cancel(); controller.close() }
              else if (item.done) controller.close()
              else controller.enqueue(item.value)
            },
            cancel: reason => reader.cancel(reason),
          })
        }
        if (stream && credentials.length) {
          stream = withholdCredentials(stream, credentials, () => {
            try { reportFailure({ route, method: request.method, status: 502, code: 'desktop_credential_withheld' }) } catch { /* Reporting never changes the answer. */ }
          })
        }
        return new Response(request.method === 'HEAD' ? null : stream, { status: response.status, statusText: response.statusText, headers: output })
      } catch (error) {
        if (error instanceof Error && error.message === 'upload_too_large') {
          return refuse(413, driveUpload ? 'drive_limit_exceeded' : 'desktop_backend_unavailable')
        }
        // A request the renderer cancelled is not a failure.
        if (signal.aborted) return failure(503, 'desktop_backend_unavailable')
        return refuse(503, 'desktop_backend_unavailable')
      }
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return failure(405, 'method_not_allowed')
    if (!root) return failure(404, 'not_found')
    let pathOnDisk = resolve(base, `.${path}`)
    if (pathOnDisk !== base && !pathOnDisk.startsWith(`${base}${sep}`)) return failure(404, 'not_found')
    // SPA routes use the same locally shipped entry; missing assets never become HTML.
    if (!extname(pathOnDisk) && !path.startsWith('/assets/')) pathOnDisk = join(base, 'index.html')
    try {
      const actualRoot = await realpath(base)
      const actual = await realpath(pathOnDisk)
      if (actual !== actualRoot && !actual.startsWith(`${actualRoot}${sep}`)) return failure(403, 'invalid_path')
      const info = await stat(actual)
      if (!info.isFile()) return failure(404, 'not_found')
      const headers = localHeaders(TYPES[extname(actual)] ?? 'application/octet-stream')
      headers.set('content-length', String(info.size))
      if (path.startsWith('/assets/')) headers.set('cache-control', 'public, max-age=31536000, immutable')
      return new Response(request.method === 'HEAD' ? null : new Uint8Array(await readFile(actual)), { headers })
    } catch { return failure(404, 'not_found') }
  }
}

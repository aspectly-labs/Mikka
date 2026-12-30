// Session-stable loopback HTTP proxy for provider model gateways. Keeps one
// loopback base URL and per-session local secret across turns while swapping
// the active turn's upstream run-scoped gateway token on every request.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { runModelCredentialSchema, type RunModelCredential } from '@mikka/protocol/device'
import { trimTrailingSlashes } from '../device-server'

export type ProviderModelCredential = Extract<RunModelCredential, { kind: 'provider' }>

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length === 1) return value[0]
  return undefined
}

function bearerToken(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim())
  return match?.[1]
}

function connectionTokens(headers: IncomingHttpHeaders): Set<string> {
  const out = new Set<string>()
  const raw = headers.connection
  const values = Array.isArray(raw) ? raw : raw ? [raw] : []
  for (const entry of values) {
    for (const part of entry.split(',')) {
      const token = part.trim().toLowerCase()
      if (token) out.add(token)
    }
  }
  return out
}

function copyHeaders(
  headers: IncomingHttpHeaders,
  extraSkip: Set<string>,
  skipHost: boolean,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (HOP_BY_HOP.has(lower) || extraSkip.has(lower) || (skipHost && lower === 'host')) continue
    out[lower] = value
  }
  return out
}

function writeJson(res: ServerResponse, status: number, body: Record<string, string>) {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

export class SessionGateway {
  readonly secret = `mkg_${randomBytes(32).toString('base64url')}`
  private readonly secretBuf = Buffer.from(this.secret, 'utf8')
  private readonly prefix: string
  private server?: Server
  private localCredential?: ProviderModelCredential
  private active?: ProviderModelCredential
  private readonly inflight = new Set<{ upstream: ClientRequest; response: ServerResponse }>()
  private closed = false

  constructor(readonly protocol: ProviderModelCredential['protocol']) {
    this.prefix = protocol === 'anthropic'
      ? '/api/model-gateway/anthropic'
      : '/api/model-gateway/openai/v1'
  }

  get credential(): ProviderModelCredential {
    if (!this.localCredential) throw new Error('Session gateway is not listening')
    return this.localCredential
  }

  async listen(): Promise<ProviderModelCredential> {
    if (this.closed) throw new Error('Session gateway is closed')
    if (this.localCredential) return this.localCredential
    const server = createServer((req, res) => this.handle(req, res))
    this.server = server
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address() as AddressInfo | null
    if (!address || typeof address === 'string') {
      await this.close()
      throw new Error('Session gateway failed to bind loopback port')
    }
    this.localCredential = {
      kind: 'provider',
      protocol: this.protocol,
      baseUrl: `http://127.0.0.1:${address.port}${this.prefix}`,
      key: this.secret,
    }
    return this.localCredential
  }

  bind(upstream: ProviderModelCredential) {
    if (this.closed) throw new Error('Session gateway is closed')
    if (upstream.protocol !== this.protocol || !runModelCredentialSchema.safeParse(upstream).success) {
      throw new Error('Invalid upstream model credential')
    }
    this.active = upstream
  }

  unbind() {
    this.active = undefined
    for (const entry of this.inflight) {
      entry.upstream.destroy()
      if (!entry.response.writableEnded) entry.response.destroy()
    }
    this.inflight.clear()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.unbind()
    const server = this.server
    this.server = undefined
    if (!server) return
    server.closeAllConnections?.()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }

  private matchesSecret(candidate: string): boolean {
    const buf = Buffer.from(candidate, 'utf8')
    return buf.length === this.secretBuf.length && timingSafeEqual(buf, this.secretBuf)
  }

  private handle(req: import('node:http').IncomingMessage, res: ServerResponse) {
    const rawUrl = req.url ?? '/'
    const queryIndex = rawUrl.indexOf('?')
    const pathname = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl
    const search = queryIndex >= 0 ? rawUrl.slice(queryIndex) : ''

    if (pathname !== this.prefix && !pathname.startsWith(`${this.prefix}/`)) {
      writeJson(res, 404, { error: 'not_found' })
      return
    }

    const authHeader = headerValue(req.headers, 'authorization')
    const bearer = bearerToken(authHeader)
    const apiKey = headerValue(req.headers, 'x-api-key')
    const hasAuthHeader = authHeader !== undefined || apiKey !== undefined
    const authValid = hasAuthHeader
      && (authHeader === undefined || (bearer !== undefined && this.matchesSecret(bearer)))
      && (apiKey === undefined || this.matchesSecret(apiKey))
    if (!authValid) {
      writeJson(res, 401, { error: 'unauthorized' })
      return
    }

    const target = this.active
    if (!target || this.closed) {
      writeJson(res, 503, { error: 'session_idle' })
      return
    }

    const suffix = pathname.slice(this.prefix.length)
    const upstreamUrl = new URL(`${trimTrailingSlashes(target.baseUrl)}${suffix}${search}`)
    const reqHeaders = copyHeaders(req.headers, connectionTokens(req.headers), true)
    if (bearer !== undefined) reqHeaders.authorization = `Bearer ${target.key}`
    if (apiKey !== undefined) reqHeaders['x-api-key'] = target.key

    const requestFn = upstreamUrl.protocol === 'https:' ? httpsRequest : httpRequest
    const upstream = requestFn(upstreamUrl, { method: req.method, headers: reqHeaders })
    const entry = { upstream, response: res }
    this.inflight.add(entry)
    const cleanup = () => { this.inflight.delete(entry) }

    upstream.once('response', upRes => {
      const resHeaders = copyHeaders(upRes.headers, connectionTokens(upRes.headers), false)
      if (!res.headersSent) {
        res.writeHead(upRes.statusCode ?? 502, resHeaders)
        res.flushHeaders()
      }
      upRes.pipe(res)
      upRes.once('end', cleanup)
      upRes.once('error', () => {
        cleanup()
        if (!res.writableEnded) res.destroy()
      })
    })
    upstream.once('error', () => {
      cleanup()
      if (!res.headersSent) writeJson(res, 502, { error: 'upstream_error' })
      else if (!res.writableEnded) res.destroy()
    })
    res.once('close', () => {
      cleanup()
      if (!res.writableEnded) upstream.destroy()
    })
    req.once('error', () => {
      cleanup()
      upstream.destroy()
    })
    req.pipe(upstream)
  }
}

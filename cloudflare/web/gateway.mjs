// Only the deployment-owned binding map selects origins. Each retained entry
// names a private, immutable Worker with its own API, cloud and static assets.
import { releaseRoutePath, versionPath } from '@mikka/protocol/route-path'
import { legacyDaemonEdgeResponse } from '@mikka/protocol/daemon-edge-cutoff'

const versionHeader = 'x-mikka-gateway-version-sha256'
const nativeVersion = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

function forward(request, service, url) {
  const outbound = url ? new Request(url, request) : new Request(request)
  outbound.headers.delete('cloudflare-workers-version-overrides')
  return service.fetch(outbound)
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const params = url.searchParams.getAll('dpl')
    const header = request.headers.get('x-deployment-id')
    const path = releaseRoutePath(url.pathname)
    // The GitHub App has one callback across releases. Its private ingress
    // forwards non-CI events to the API and owns the signed CI queue.
    if (Object.hasOwn(env, 'GITHUB_WEBHOOK') && (path === '/mikka/api/webhooks/github' || path === '/mikka/api/webhooks/github/')) {
      if (typeof env.GITHUB_WEBHOOK?.fetch !== 'function') {
        return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } })
      }
      // This public POST route keeps the API dispatcher's anonymous method
      // discovery contract even when its signed delivery has a separate owner.
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: { allow: 'OPTIONS, POST', 'cache-control': 'no-store' } })
      }
      if (path === url.pathname) return forward(request, env.GITHUB_WEBHOOK)
      url.pathname = path
      return forward(request, env.GITHUB_WEBHOOK, url)
    }
    // Reject retired legacy desktop daemons and removed heartbeats at the
    // public gateway edge before invoking any release or BusinessApi Worker.
    const cutoff = legacyDaemonEdgeResponse(request)
    if (cutoff) return cutoff
    const api = path.startsWith('/mikka/api/')
    const pinnedAsset = url.pathname.startsWith('/mikka/') && /\/[^/]+\.[^/]+$/.test(path) && !api
    let id = env.CURRENT_RELEASE
    if (path !== versionPath && (api || pinnedAsset)) {
      if (params.length > 1 || (header !== null && params.length && header !== params[0])) {
        return Response.json({ error: 'deploymentPinConflict' }, { status: 400, headers: { 'cache-control': 'no-store' } })
      }
      id = header ?? params[0] ?? id
    }
    const binding = env.RELEASES && Object.hasOwn(env.RELEASES, id) ? env.RELEASES[id] : null
    if (!binding || !Object.hasOwn(env, binding) || typeof env[binding]?.fetch !== 'function') {
      const current = id === env.CURRENT_RELEASE
      return Response.json({ error: current ? 'deploymentUnavailable' : 'deploymentExpired' }, {
        status: current ? 503 : 409, headers: { 'cache-control': 'no-store' },
      })
    }
    // Only server-selected pins cross the private service boundary. Keep the
    // original body, signal, cookies, streaming and WebSocket upgrade intact.
    const versionRead = path === versionPath && (request.method === 'GET' || request.method === 'HEAD')
    if (!versionRead) return forward(request, env[binding])
    const outbound = new Request(request)
    outbound.headers.delete('cloudflare-workers-version-overrides')
    outbound.headers.delete(versionHeader)
    const upstream = await env[binding].fetch(outbound)
    if (upstream.status === 101) return upstream
    const version = env.CF_VERSION_METADATA?.id
    const attest = upstream.ok && typeof version === 'string' && nativeVersion.test(version)
    if (!attest && !upstream.headers.has(versionHeader)) return upstream

    const response = new Response(upstream.body, upstream)
    response.headers.delete(versionHeader)
    if (attest) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(version))
      response.headers.set(versionHeader, Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(''))
    }
    return response
  },
}

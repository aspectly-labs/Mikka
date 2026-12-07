import { versionPath } from '../../../cloudflare/web/route-path.mjs'

/** Publish the identity of the actual staged Web in the isolated Node build.
 * Keep legacy fields and the original response's HTTP behavior. */
export async function servedVersion(request, response, web) {
  const upstream = await response
  if (!web || request.method !== 'GET' || new URL(request.url).pathname !== versionPath || upstream.status !== 200) return upstream
  const version = await upstream.json()
  const identity = Object.hasOwn(version, 'apiVersion') ? { apiBuild: version.build, apiOverlaySha: version.overlaySha } : {}
  return Response.json({ ...version, ...identity, build: web.build, overlaySha: web.overlaySha }, { headers: upstream.headers })
}

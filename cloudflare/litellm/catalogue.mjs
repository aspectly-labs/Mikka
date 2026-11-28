import { timingSafeEqual } from 'node:crypto'
import catalogue from '../../deploy/litellm/catalogue.json' with { type: 'json' }

const target = new URL(catalogue.target)
if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash)
  throw new Error('LITELLM_CATALOGUE_CONFIGURATION_INVALID')

const no = status => new Response(null, { status, headers: { 'cache-control': 'no-store' } })

/** Only the API's current master credential takes this metadata shortcut.
 * Other credentials retain LiteLLM's existing virtual-key authorization. */
export function catalogueRequest(request, masterKey) {
  if (request.headers.has('x-litellm-api-key') || typeof masterKey !== 'string' || masterKey.length < 32) return null
  const actual = new TextEncoder().encode(request.headers.get('authorization') ?? '')
  const expected = new TextEncoder().encode(`Bearer ${masterKey}`)
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
  return readCatalogue(request)
}

async function readCatalogue(request) {
  try {
    // This is the caller's existing catalogue-read budget. Keep it attached
    // to the upstream body too: headers alone do not finish the read.
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
    const response = await fetch(target, { method: 'GET', headers: { accept: 'application/json' },
      redirect: 'manual', cache: 'no-store', signal })
    const contentType = response.headers.get('content-type') ?? ''
    if (!response.ok || !/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(contentType)) {
      response.body?.cancel().catch(() => {})
      return no(502)
    }
    const body = response.body?.pipeThrough(new TransformStream(), { signal }) ?? null
    return new Response(body, { status: response.status,
      headers: { 'content-type': contentType, 'cache-control': 'no-store' } })
  } catch {
    return no(502)
  }
}

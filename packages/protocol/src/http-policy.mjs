import { parseRequestCookies } from './http-cookies.mjs'
import { localeCookies, localeCookiesCurrent, storedLocale } from './locale-cookie.mjs'

export const baseSecurityHeaders = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=63072000',
  'x-frame-options': 'SAMEORIGIN',
  'permissions-policy': 'camera=(), microphone=(self), geolocation=()',
}

function decodedPath(pathname) { try { return decodeURIComponent(pathname) } catch { return null } }
export function isMachinePath(pathname) {
  const path = decodedPath(pathname)
  // Invalid encoding and encoded machine names must never receive a SPA 200.
  return path === null || /^\/(?:mikka\/)?(?:api|v1|trpc|\.well-known|w)(?:\/|$)/.test(path)
}

export function isPagePath(pathname) {
  const path = decodedPath(pathname)
  return path !== null && (path === '/mikka' || path.startsWith('/mikka/'))
    && !isMachinePath(path) && !path.includes('.') && !/^\/mikka\/(?:assets|@vite|@react-refresh|src|node_modules)(?:\/|$)/.test(path)
}
export function securityHeaders(pathname, current = undefined) {
  const headers = new Headers(current)
  for (const [name, value] of Object.entries(baseSecurityHeaders)) if (!headers.has(name)) headers.set(name, value)
  const path = (decodedPath(pathname) ?? pathname).replace(/^\/mikka(?=\/|$)/, '').replace(/^\/(?:en|zh-CN)(?=\/|$)/, '')
  if (/^\/(?:api\/auth\/)?(?:verify-email|reset-password|device)(?:\/|$)/.test(path) || /^\/a(?:\/|$)/.test(path)) {
    headers.set('referrer-policy', 'no-referrer'); headers.set('cache-control', 'no-store')
  }
  return headers
}
export function applySecurityHeaders(request, response) {
  const secured = new Response(response.body, { status: response.status, statusText: response.statusText, headers: securityHeaders(new URL(request.url).pathname, response.headers) })
  // Nitro's upgrade adapter resolves these hooks after the HTTP fetch chain.
  // Preserve route hooks and authority-rejection hooks across header wrapping.
  if (response.crossws) secured.crossws = response.crossws
  return secured
}

/** Strip a trailing slash before every route. Work on the literal URL path:
 * an encoded slash must never become a separator. */
export function trailingSlashRedirect(request) {
  const url = new URL(request.url)
  if (url.pathname.length <= 1 || !url.pathname.endsWith('/')) return undefined
  url.pathname = url.pathname.slice(0, -1)
  return new Response(null, { status: 308, headers: { location: url.href } })
}

function redirectOptions(options, environment) {
  const base = environment() ?? {}
  return {
    production: options.production === undefined ? base.production : options.production,
    legacyHost: options.legacyHost === undefined ? base.legacyHost : options.legacyHost,
    origin: options.origin === undefined ? base.origin : options.origin,
    edition: options.edition === undefined ? base.edition : options.edition,
  }
}

/**
 * Create the runtime binding for the shared edge HTTP policy. The policy owns
 * URL, redirect, security-header, cookie and document composition semantics;
 * the caller owns runtime-specific parsing libraries and environment lookup so
 * independently deployed units do not need to resolve another deployment's
 * dependency closure.
 *
 * @param {{
 *   parseMediaType: (accept: string, supported: string[]) => string | undefined,
 *   parseLanguages: (acceptLanguage: string) => string[],
 *   matchLocales: (requested: string[], available: string[], defaultLocale: string) => string,
 *   environment?: () => { production?: boolean, legacyHost?: string, origin?: string, edition?: string },
 * }} dependencies
 */
export function createHttpPolicy({ parseMediaType, parseLanguages, matchLocales, environment = () => ({}) }) {
  if (typeof parseMediaType !== 'function' || typeof parseLanguages !== 'function' || typeof matchLocales !== 'function') {
    throw new TypeError('httpPolicy:dependenciesInvalid')
  }

  function prefersServerHtml(request) {
    return parseMediaType(request.headers.get('accept') ?? '*/*', ['application/json', 'text/html']) === 'text/html'
  }

  function pageRedirect(request, options = {}) {
    const { production, legacyHost, origin, edition } = redirectOptions(options, environment)
    const canonical = trailingSlashRedirect(request)
    if (canonical) return canonical
    const url = new URL(request.url), path = url.pathname
    const redirect = (pathname, status = 307, reset = false) => {
      const target = new URL(url); target.pathname = pathname; if (reset) target.search = ''
      return new Response(null, { status, headers: { location: target.href } })
    }
    if (legacyHost && origin && url.host === legacyHost) {
      const target = new URL(origin); target.pathname = `/mikka${path === '/' ? '' : path}`; target.search = url.search
      return new Response(null, { status: 308, headers: { location: target.href } })
    }
    if (path === '/') return redirect('/mikka')
    // The official App keeps /mikka as its Setup URL. Only the cloud broker's
    // namespaced state continues into its authenticated one-use callback.
    const state = url.searchParams.get('state'), installationId = url.searchParams.get('installation_id')
    if (edition === 'cloud' && request.method === 'GET' && /^\/mikka(?:\/(?:en|zh-CN))?$/.test(path)
      && /^mikka-gh\.[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(state ?? '') && /^\d{1,20}$/.test(installationId ?? '')
      && url.searchParams.getAll('state').length === 1 && url.searchParams.getAll('installation_id').length === 1) {
      const target = new URL('/mikka/cloud/v1/github/setup', url.origin)
      target.searchParams.set('state', state); target.searchParams.set('installation_id', installationId)
      return new Response(null, { status: 302, headers: { location: target.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } })
    }
    if (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/oauth-authorization-server/mikka/api/auth') return redirect('/mikka/.well-known/oauth-authorization-server')
    if (path === '/.well-known/oauth-protected-resource/mikka/api/mcp') return redirect('/mikka/.well-known/oauth-protected-resource')
    const device = /^\/mikka(\/(?:en|zh-CN))?\/devices$/.exec(path)
    if (device) { const target = new URL(url); target.pathname = '/mikka/settings'; target.searchParams.set('section', 'devices'); return new Response(null, { status: 307, headers: { location: target.href } }) }
    if (!isPagePath(path)) return undefined
    const preview = /^\/mikka(\/(?:en|zh-CN))?\/preview(\/settings)?$/.exec(path)
    if (production && preview) {
      const target = new URL(url); target.pathname = `/mikka${preview[2] ? '/settings/members' : ''}`; target.search = ''
      if (preview[2]) { if (url.searchParams.has('workspace')) target.searchParams.set('workspace', url.searchParams.get('workspace')); if (url.searchParams.get('invite') === '1') target.searchParams.set('invite', '1') }
      return new Response(null, { status: 307, headers: { location: target.href } })
    }
  }

  /** A document response keeps the locale cookies in step with the page it
   * serves, and sends Set-Cookie only when one of them is missing or holds
   * another value. Which names are written is the migration phase's choice
   * (`@mikka/protocol/locale-cookie`).
   *
   * URLs no longer carry `/en` or `/zh-CN` prefixes: locale is driven by cookie
   * and Accept-Language. Legacy `/mikka/en/...`, `/mikka/zh-CN/...`, and
   * `/mikka/zh/...` links redirect cleanly to their unprefixed path while
   * updating the locale cookie to preserve the link's language.
   * @returns {{locale:'en'|'zh-CN', redirect?:Response, cookies?:string[]}} */
  function localizePage(request) {
    const url = new URL(request.url)
    const explicitMatch = /^\/mikka\/(en|zh-cn|zh)(?=\/|$)/i.exec(url.pathname)
    const explicit = explicitMatch ? (explicitMatch[1].toLowerCase() === 'en' ? 'en' : 'zh-CN') : undefined
    const cookies = parseRequestCookies(request.headers.get('cookie'))
    let locale = explicit ?? storedLocale(name => cookies.get(name))
    if (!locale) {
      try { locale = matchLocales(parseLanguages(request.headers.get('accept-language') ?? '').filter(value => value !== '*'), ['zh-CN', 'en'], 'zh-CN') }
      catch { locale = 'zh-CN' }
    }
    if (locale !== 'en') locale = 'zh-CN'
    const destination = explicitMatch ? (`/mikka${url.pathname.slice(explicitMatch[0].length)}`) : undefined
    const update = request.headers.get('sec-fetch-dest') === 'document' && !localeCookiesCurrent(name => cookies.get(name), locale)
    const result = { locale, ...(update ? { cookies: localeCookies(locale) } : {}) }
    if (destination) { url.pathname = destination; return { ...result, redirect: new Response(null, { status: 307, headers: { location: url.href } }) } }
    return result
  }

  async function pageResponse(request, render, options = {}) {
    const redirect = pageRedirect(request, options)
    if (redirect) return applySecurityHeaders(request, redirect)
    const path = new URL(request.url).pathname
    if (!isPagePath(path)) return applySecurityHeaders(request, new Response(null, { status: 404 }))
    if (!['GET', 'HEAD'].includes(request.method)) return applySecurityHeaders(request, new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } }))
    const localized = localizePage(request)
    const documentHeaders = headers => {
      headers.set('cache-control', 'no-store'); headers.set('vary', 'Accept-Language, Cookie')
      for (const cookie of localized.cookies ?? []) headers.append('set-cookie', cookie)
      return headers
    }
    if (localized.redirect) { documentHeaders(localized.redirect.headers); return applySecurityHeaders(request, localized.redirect) }
    const html = request.method === 'HEAD' ? null : (await render()).replace(/<html\b[^>]*\blang="[^"]*"/, `<html lang="${localized.locale}"`)
    return applySecurityHeaders(request, new Response(html, { headers: documentHeaders(new Headers({ 'content-type': 'text/html; charset=utf-8' })) }))
  }

  return {
    prefersServerHtml,
    pageRedirect,
    localizePage,
    pageResponse,
  }
}

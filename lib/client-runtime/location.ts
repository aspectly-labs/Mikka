/**
 * The browser's location as the application's router state: a history write
 * notifies subscribers, and hooks read the current URL without a server read.
 *
 * Shared by Web and Desktop; the desktop window installs the same listener.
 */
import { useMemo, useSyncExternalStore } from 'react'
import { storedLocale } from '@mikka/protocol/locale-cookie'
import { BASE_PATH, withBasePath } from '@/lib/base-path'
import { mobileTaskLocation } from '@/lib/web-connection/mobile-task-location'
import { serverDocumentKind, serverPageKind } from '@/lib/server-pages'
import { extractWorkspaceSlug } from '@/lib/workspace-slug'

export type Locale = 'zh-CN' | 'en'
export type Href = string | { pathname?: string; query?: Record<string, string | number | boolean | readonly string[] | null | undefined>; hash?: string }
export const REFRESH_EVENT = 'mikka:desktop-refresh'
const LOCATION_EVENT = 'mikka:desktop-location'
const LOCALE_EVENT = 'mikka:locale'
const LOCALE_STORAGE_KEY = 'mikka:locale'
const windowLocales = new WeakMap<object, Locale>()
let installed = false

/** Next updates its hooks after history writes; the local router keeps that same
 * contract, including the existing workspace's task-origin marks in history.state. */
export function installNavigation() {
  if (installed) return
  installed = true
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = window.history[method].bind(window.history)
    window.history[method] = (data: unknown, unused: string, url?: string | URL | null) => {
      original(data, unused, url)
      // Desktop tabs keep this in-app navigation in their own back/forward history.
      const next = new URL(url ?? window.location.href, window.location.href)
      window.dispatchEvent(new CustomEvent('mikka:desktop-history', { detail: { method, href: `${next.pathname}${next.search}${next.hash}` } }))
      // Let the workspace finish recording its own query before React observes it.
      queueMicrotask(() => window.dispatchEvent(new Event(LOCATION_EVENT)))
    }
  }
}

const subscribe = (changed: () => void) => {
  window.addEventListener(LOCATION_EVENT, changed)
  window.addEventListener('popstate', changed)
  window.addEventListener('hashchange', changed)
  return () => {
    window.removeEventListener(LOCATION_EVENT, changed)
    window.removeEventListener('popstate', changed)
    window.removeEventListener('hashchange', changed)
  }
}
const snapshot = () => mobileTaskLocation(window.location.href)

export function useLocation() {
  const href = useSyncExternalStore(subscribe, snapshot, snapshot)
  return useMemo(() => new URL(href), [href])
}

export function withoutBase(pathname: string) {
  return BASE_PATH && (pathname === BASE_PATH || pathname.startsWith(`${BASE_PATH}/`))
    ? pathname.slice(BASE_PATH.length) || '/'
    : pathname
}

function readCookieLocale(): Locale | undefined {
  if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
  if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') return undefined
  const raw = document.cookie
  if (!raw) return undefined
  const cookies = new Map<string, string>()
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    try { cookies.set(name, decodeURIComponent(value)) } catch { /* ignore malformed */ }
  }
  return storedLocale(name => cookies.get(name))
}

function readStoredClientLocale(): Locale | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    const value = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    return value === 'en' || value === 'zh-CN' ? value : undefined
  } catch {
    return undefined
  }
}

function readNavigatorLocale(): Locale | undefined {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return undefined
  const candidates = Array.isArray(navigator.languages) && navigator.languages.length > 0
    ? navigator.languages
    : navigator.language ? [navigator.language] : []
  for (const raw of candidates) {
    const tag = raw.trim().toLowerCase()
    if (tag === 'en' || tag.startsWith('en-')) return 'en'
    if (tag === 'zh' || tag.startsWith('zh-')) return 'zh-CN'
  }
  return undefined
}

/** Resolve the active client locale from explicit selection, cookie, localStorage,
 * SSR `<html lang>`, or browser language preference. */
export function getClientLocale(): Locale {
  if (typeof window !== 'undefined') {
    const explicit = windowLocales.get(window)
    if (explicit) return explicit
  }
  const cookie = readCookieLocale()
  if (cookie) return cookie
  const stored = readStoredClientLocale()
  if (stored) return stored
  if (typeof document !== 'undefined') {
    const lang = document.documentElement?.lang
    if (lang === 'en' || lang === 'zh-CN') return lang
  }
  return readNavigatorLocale() ?? 'zh-CN'
}

/** Update the active client locale reactively (without changing the URL path). */
export function setClientLocale(next: string): void {
  if (next !== 'en' && next !== 'zh-CN') return
  if (typeof window !== 'undefined') {
    windowLocales.set(window, next)
    try { window.localStorage.setItem(LOCALE_STORAGE_KEY, next) } catch { /* storage unavailable */ }
  }
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = next
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(LOCALE_EVENT))
  }
}

const subscribeLocale = (changed: () => void) => {
  window.addEventListener(LOCALE_EVENT, changed)
  window.addEventListener(LOCATION_EVENT, changed)
  window.addEventListener('popstate', changed)
  return () => {
    window.removeEventListener(LOCALE_EVENT, changed)
    window.removeEventListener(LOCATION_EVENT, changed)
    window.removeEventListener('popstate', changed)
  }
}

export function useClientLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getClientLocale, () => 'zh-CN')
}

export function localeOf(pathname?: string): Locale {
  if (pathname !== undefined) {
    const path = withoutBase(pathname)
    if (path === '/en' || path.startsWith('/en/')) return 'en'
    if (path === '/zh-CN' || path.startsWith('/zh-CN/')) return 'zh-CN'
  }
  return getClientLocale()
}

export function withoutLocale(pathname: string) {
  const path = withoutBase(pathname)
  return path === '/en' || path === '/zh-CN' ? '/'
    : path.replace(/^\/(?:en|zh-CN)(?=\/)/, '')
}

export function hrefString(href: Href): string {
  if (typeof href === 'string') return href
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(href.query ?? {})) {
    if (Array.isArray(value)) value.forEach(item => query.append(key, item))
    else if (value !== undefined && value !== null) query.set(key, String(value))
  }
  const search = query.toString()
  return `${href.pathname ?? '/'}${search ? `?${search}` : ''}${href.hash ? `#${href.hash.replace(/^#/, '')}` : ''}`
}

/** URLs no longer carry `/en` or `/zh-CN` prefixes: normalize any legacy prefix
 * away while preserving query parameters, hash, and external URLs. */
export function localeHref(href: Href, _locale?: string): string {
  const value = hrefString(href)
  if (!value.startsWith('/') || value.startsWith('//')) return value
  const url = new URL(value, 'https://desktop.invalid')
  const pathname = withoutLocale(url.pathname)
  return `${pathname}${url.search}${url.hash}`
}

export function isOwnURL(url: URL) {
  // Custom schemes need a protocol/host comparison: URL.origin can be "null"
  // outside Electron, and unrelated opaque origins must never compare equal.
  return url.protocol === window.location.protocol && url.host === window.location.host
}

/** HTTP API/auth callbacks and machine endpoints must reach the server rather
 * than becoming an in-memory SPA route. Keep the actual page set explicit. */
export function isClientRoute(url: URL) {
  if (!isOwnURL(url)) return false
  // A self-hosted auth document must return ordinary business navigation to
  // the server entry. The official app and installed clients have no marker.
  if (serverDocumentKind() && !serverPageKind(url)) return false
  const path = withoutLocale(url.pathname)
  return ['/', '/dashboard', '/devices', '/device', '/settings', '/settings/teams', '/settings/members', '/workspaces/new', '/sign-in', '/sign-up', '/forgot-password', '/reset-password', '/verify-email', '/oauth/consent'].includes(path)
    || /^\/(?:invite|organization-invite|a|w)\/[^/]+$/.test(path)
    || extractWorkspaceSlug(path) !== null
}

export function navigate(href: Href, replace = false, options?: { scroll?: boolean; locale?: string }, localized = false) {
  if (options?.locale === 'en' || options?.locale === 'zh-CN') setClientLocale(options.locale)
  const value = localized ? localeHref(href, options?.locale) : hrefString(href)
  const url = new URL(withBasePath(value), window.location.href)
  if (!isOwnURL(url)) {
    if (window.location.protocol === 'mikka:') void window.mikka?.app.openExternal(url.href)
    else window.location.assign(url.href)
    return
  }
  if (!isClientRoute(url)) {
    window.location[replace ? 'replace' : 'assign'](url.href)
    return
  }
  const previous = window.location.pathname
  window.history[replace ? 'replaceState' : 'pushState'](window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
  // The shared workspace's navigation listener owns dirty-draft guards and
  // choosing the visible bot, thread, Artifact and settings section.
  window.dispatchEvent(new Event('mikka:navigate'))
  if (options?.scroll !== false && previous !== url.pathname) window.scrollTo(0, 0)
}

export function refresh() { window.dispatchEvent(new Event(REFRESH_EVENT)) }

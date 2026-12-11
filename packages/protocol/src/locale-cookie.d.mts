export const LOCALE_COOKIE: 'mikka-locale'
export const LEGACY_LOCALE_COOKIE: 'NEXT_LOCALE'
export const LOCALE_COOKIE_MAX_AGE: 31536000
export const WRITTEN_LOCALE_COOKIES: readonly ['mikka-locale', 'NEXT_LOCALE']

export type StoredLocale = 'zh-CN' | 'en'
export function storedLocale(read: (name: string) => string | undefined): StoredLocale | undefined
export function localeCookies(locale: string, path?: string): string[]
export function localeCookiesCurrent(read: (name: string) => string | undefined, locale: string): boolean

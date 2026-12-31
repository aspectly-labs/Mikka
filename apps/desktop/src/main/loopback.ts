import { randomBytes } from 'node:crypto'
import type { ServerResponse } from 'node:http'

const COPY = {
  'zh-CN': { returning: '正在返回 Mikka…', done: '已登录，可以关闭此页', open: '打开 Mikka' },
  en: { returning: 'Returning to Mikka…', done: 'Signed in. You can close this page.', open: 'Open Mikka' },
} as const

type LoopbackLocale = keyof typeof COPY

/** The system browser's preferred language; Chinese is the app default. */
export function loopbackLocale(acceptLanguage: string | undefined): LoopbackLocale {
  const tags = (acceptLanguage ?? '').split(',').map((part, index) => {
    const [tag = '', ...params] = part.trim().toLowerCase().split(';')
    const q = Number(params.find(param => param.trim().startsWith('q='))?.trim().slice(2) ?? 1)
    return { tag, q: Number.isFinite(q) ? q : 0, index }
  }).filter(item => item.q > 0).sort((a, b) => b.q - a.q || a.index - b.index)
  for (const { tag } of tags) {
    if (tag === 'zh' || tag.startsWith('zh-')) return 'zh-CN'
    if (tag === 'en' || tag.startsWith('en-')) return 'en'
  }
  return 'zh-CN'
}

const escape = (value: string) => value.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`)

/**
 * The browser tab's last page. With an app link, it opens the link at once:
 * the system brings the app to the front, which the app cannot do itself on
 * macOS. Then it tries to close the tab; a browser that refuses (the tab has
 * history) shows that sign-in is done, and the link again as a button.
 */
export function sendReturnPage(response: ServerResponse, locale: LoopbackLocale, link?: string): void {
  const copy = COPY[locale]
  if (!link) {
    response.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" })
    response.end(`<!doctype html><html lang="${locale}"><meta charset="utf-8"><title>Mikka</title><p>${copy.returning}</p></html>`)
    return
  }
  const nonce = randomBytes(16).toString('base64')
  response.writeHead(200, {
    'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  })
  response.end(`<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mikka</title>`
    + `<style nonce="${nonce}">body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f5f4;color:#1c1917}main{display:flex;flex-direction:column;align-items:center;gap:1rem;padding:2rem;text-align:center}p{margin:0}a{padding:.5rem 1rem;border-radius:.5rem;background:#1c1917;color:#fafaf9;font-size:.875rem;font-weight:500;text-decoration:none}a[hidden]{display:none}@media (prefers-color-scheme:dark){body{background:#0c0a09;color:#fafaf9}a{background:#fafaf9;color:#1c1917}}</style>`
    + `<main><p id="status">${copy.returning}</p><a id="open" href="${escape(link)}" hidden>${copy.open}</a></main>`
    + `<script nonce="${nonce}">(()=>{const status=document.getElementById('status'),open=document.getElementById('open');location.href=open.href;setTimeout(()=>{window.close();status.textContent=${JSON.stringify(copy.done)};open.hidden=false},1000)})()</script></html>`)
}

export interface LoopbackAuthServer {
  callback: string
  close(): void
}

import test from 'node:test'
import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'

import { loopbackLocale, sendReturnPage } from './loopback'

function captureReturnPage(locale: 'zh-CN' | 'en', link?: string) {
  let status = 0
  let headers: Record<string, string> = {}
  let body = ''
  const response = {
    writeHead(code: number, map: Record<string, string>) { status = code; headers = map },
    end(chunk: string) { body = chunk },
  } as unknown as ServerResponse
  sendReturnPage(response, locale, link)
  return { status, headers, body }
}

test('the return page follows the browser language and defaults to Chinese', () => {
  assert.equal(loopbackLocale('zh-CN,zh;q=0.9,en;q=0.8'), 'zh-CN')
  assert.equal(loopbackLocale('zh-TW'), 'zh-CN')
  assert.equal(loopbackLocale('en-GB,en;q=0.9'), 'en')
  assert.equal(loopbackLocale('fr-FR,en;q=0.5,zh;q=0.4'), 'en')
  assert.equal(loopbackLocale('en;q=0.2,zh-CN;q=0.8'), 'zh-CN')
  assert.equal(loopbackLocale(undefined), 'zh-CN')
  assert.equal(loopbackLocale('fr'), 'zh-CN')
})

test('sendReturnPage renders localized static fallback without a link and escapes the link with nonce CSP', () => {
  const en = captureReturnPage('en')
  assert.equal(en.status, 200)
  assert.equal(en.body, '<!doctype html><html lang="en"><meta charset="utf-8"><title>Mikka</title><p>Returning to Mikka…</p></html>')
  const zh = captureReturnPage('zh-CN')
  assert.equal(zh.body, '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Mikka</title><p>正在返回 Mikka…</p></html>')
  const withLink = captureReturnPage('en', 'mikka-auth://auth/done?id=abc&x=<1>')
  assert.match(withLink.headers['Content-Security-Policy'] ?? '', /script-src 'nonce-/)
  assert.ok(withLink.body.includes('href="mikka-auth://auth/done?id=abc&#38;x=&#60;1&#62;"'))
})

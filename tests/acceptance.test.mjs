import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { getCookies } from 'better-auth/cookies'

test('预览分区 Cookie 保持 HttpOnly、Secure 和 SameSite=None', async () => {
  const source = await readFile(new URL('../lib/auth.ts', import.meta.url), 'utf8')
  // The partitioned cookie stays limited to an https development origin, inside advanced.
  assert.match(source, /advanced: \{[\s\S]*\.\.\.\(isDevelopmentEnv\(\) && authBaseURL\?\.startsWith\('https:\/\/'\) \? \{\s*defaultCookieAttributes: \{ sameSite: 'none' as const, secure: true, partitioned: true \},?\s*\} : \{\}\)/)
  const { sessionToken } = getCookies({
    baseURL: 'https://preview.example.com',
    advanced: { defaultCookieAttributes: { sameSite: 'none', secure: true, partitioned: true } },
  })
  assert.equal(sessionToken.attributes.partitioned, true)
  assert.equal(sessionToken.attributes.secure, true)
  assert.equal(sessionToken.attributes.sameSite, 'none')
  assert.equal(sessionToken.attributes.httpOnly, true)
  assert.equal(sessionToken.attributes.path, '/')
  assert.equal(getCookies({ baseURL: 'https://app.example.com' }).sessionToken.attributes.partitioned, undefined)
})

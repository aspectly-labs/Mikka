import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'

test('page requests never wait for unrelated AI routes or readiness marker files', async () => {
  // The document is served by the SPA page policy and, in development, by the
  // Vite fallback; neither waits for a preview-readiness marker.
  const policy = await readFile(new URL('../apps/api/runtime/http-policy.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(policy, /waitForPreviewReady|PREVIEW_READY_FILE|await ready/)
  assert.match(policy, /createHttpPolicy/)
  const { pageResponse } = await import('../apps/api/runtime/http-policy.mjs')
  assert.equal(typeof pageResponse, 'function')
  const dev = await readFile(new URL('../apps/api/scripts/dev-http.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(dev, /waitForPreviewReady|PREVIEW_READY_FILE|await ready/)
  assert.match(dev, /join\(server\.config\.root, 'index\.html'\)/)
})

test('the preview document excludes inline environment variables and retired OpenUI devtools', async () => {
  const runtime = await readFile(new URL('../apps/frontend/src/web/runtime.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(runtime, /openui\.devtools/)
  const html = await readFile(new URL('../apps/frontend/index.html', import.meta.url), 'utf8')
  assert.doesNotMatch(html, /process\.env/)
  assert.doesNotMatch(html, /openui\.devtools/)
})

import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { isPreviewWarmupEnabled, warmPreview, previewWarmupPaths } from '../scripts/dev-preview.mjs'
import { pageResponse } from '../apps/api/runtime/http-policy.mjs'
import { developmentDocument } from '../apps/api/scripts/dev-http.mjs'

test('background precompilation is enabled by default and only explicit zero disables it', () => {
  assert.equal(isPreviewWarmupEnabled({}), true)
  assert.equal(isPreviewWarmupEnabled({ PREVIEW_WARMUP: '1' }), true)
  assert.equal(isPreviewWarmupEnabled({ PREVIEW_WARMUP: '' }), true)
  assert.equal(isPreviewWarmupEnabled({ PREVIEW_WARMUP: '0' }), false)
})

test('startup compiles chat, images, history and workspace with read-only HEAD requests', async () => {
  const seen = []
  await warmPreview('http://127.0.0.1:3100', {
    fetcher: async (url, options) => {
      seen.push(url.pathname)
      assert.equal(url.port, '3100')
      assert.equal(options.method, 'HEAD')
      assert.equal(options.redirect, 'manual')
      return new Response(null, { status: 401 })
    }, log: () => {},
  })
  assert.deepEqual(seen, previewWarmupPaths.map(path => path === '/' ? '/mikka' : `/mikka${path}`))
  assert.ok(seen.includes('/mikka'))
  assert.ok(seen.includes('/mikka/api/agent'))
})

test('startup begins every warmup without waiting for other routes', async () => {
  const started = []
  const releases = []
  const warming = warmPreview('http://localhost:3000', {
    fetcher: url => {
      started.push(url.pathname)
      return new Promise(resolve => releases.push(() => resolve(new Response(null, { status: 401 }))))
    }, log: () => {},
  })
  assert.equal(started.length, previewWarmupPaths.length)
  releases.forEach(release => release())
  await warming
})

test('startup supports deployments without a base path', async () => {
  const seen = []
  await warmPreview('http://localhost:3000', {
    basePath: '',
    fetcher: async url => {
      seen.push(url.pathname)
      return new Response(null, { status: 401 })
    }, log: () => {},
  })
  assert.deepEqual(seen, previewWarmupPaths)
})

test('page warmup accepts the sign-in redirect but API redirects remain failures', async () => {
  await warmPreview('http://localhost:3000', {
    fetcher: async url => new Response(null, { status: url.pathname === '/mikka' ? 307 : 401 }), log: () => {},
  })
})

test('compile failures cannot report preview ready', async () => {
  for (const status of [404, 500, 503, 307]) {
    await assert.rejects(warmPreview('http://localhost:3000', {
      fetcher: async () => new Response(null, { status }), log: () => {},
    }), new RegExp(`HTTP ${status}`))
  }
})

test('optional warmup aborts a stalled request instead of hanging startup work', async () => {
  const keepAlive = setInterval(() => {}, 1000)
  let calls = 0
  try {
    await assert.rejects(warmPreview('http://localhost:3000', {
      timeout: 10,
      fetcher: async (_url, { signal }) => {
        calls++
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      },
      log: () => {},
    }), { name: 'TimeoutError' })
    assert.equal(calls, previewWarmupPaths.length)
  } finally {
    clearInterval(keepAlive)
  }
})

test('page requests never wait for unrelated AI routes or readiness marker files', { timeout: 5000 }, async t => {
  // The document is served by the SPA page policy and, in development, by the
  // Vite fallback; neither waits for a preview-readiness marker.
  const policy = await readFile(new URL('../apps/api/runtime/http-policy.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(policy, /waitForPreviewReady|PREVIEW_READY_FILE|await ready/)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const warming = warmPreview('http://localhost:3100', {
    fetcher: async url => {
      if (url.pathname === '/mikka/api/agent') {
        started.resolve()
        await release.promise
      }
      return new Response(null, { status: 200 })
    }, log: () => {},
  })
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('document made a network request') })
  try {
    await started.promise
    const html = '<!doctype html><title>preview document</title>'
    for (const serve of [pageResponse, developmentDocument]) {
      const response = await serve(new Request('http://localhost:3100/mikka/settings'), () => html)
      assert.equal(response.status, 200)
      assert.equal(await response.text(), html)
    }
    assert.equal(network.mock.callCount(), 0)
  } finally {
    release.resolve()
    await warming
  }
  const dev = await readFile(new URL('../apps/api/scripts/dev-http.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(dev, /waitForPreviewReady|PREVIEW_READY_FILE|await ready/)
  assert.match(dev, /apps\/frontend\/index\.html/)
})

test('preview bootstrap script runs before any application import, and no inline env or retired OpenUI devtools lands in the document', async () => {
  const runtime = await readFile(new URL('../apps/frontend/scripts/frontend-runtime.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(runtime, /openui\.devtools/)
  const html = await readFile(new URL('../apps/frontend/index.html', import.meta.url), 'utf8')
  assert.doesNotMatch(html, /process\.env/)
  assert.doesNotMatch(html, /openui\.devtools/)
})

test('startup preserves readiness output and starts default warmup without awaiting it', async () => {
  const script = await readFile(new URL('../scripts/dev-preview.mjs', import.meta.url), 'utf8')
  assert.match(script, /!isPreviewWarmupEnabled\(\) \|\| warming/)
  assert.match(script, /void warmPreview\(/)
  assert.match(script, /timeout = 120000/)
  assert.match(script, /process\.stdout\.write\(text\)/)
  assert.doesNotMatch(script, /PREVIEW_READY_FILE|writeFile|text\.replace/)
})

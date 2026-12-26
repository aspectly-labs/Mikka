import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { Window } from 'happy-dom'
import postcss from 'postcss'

test('offline and update documents deny external resources, injected base URLs and form submissions', async () => {
  for (const page of ['offline', 'update']) {
    const html = await readFile(new URL(`../src/${page}.html`, import.meta.url), 'utf8')
    const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1]
    assert.equal(policy, "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'")
  }
})

test('the standalone offline card keeps its native text rendering', async () => {
  const html = await readFile(new URL('../src/offline.html', import.meta.url), 'utf8')
  const stylesheet = /<style>([\s\S]*?)<\/style>/.exec(html)[1]
  const declarations = new Map()
  postcss.parse(stylesheet).walkRules(rule => {
    if (rule.selector === 'body') for (const node of rule.nodes) {
      if (node.type === 'decl') declarations.set(node.prop, node.value)
    }
  })
  for (const property of ['-webkit-font-smoothing', 'font-synthesis', 'text-rendering']) {
    assert.equal(declarations.get(property), 'auto', `${property} must match the standalone fallback`)
  }
})

test('offline status matches the localized desktop messages without a display timer', async () => {
  const html = await readFile(new URL('../src/offline.html', import.meta.url), 'utf8')
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1]
  assert.ok(script)
  for (const locale of ['en', 'zh-CN']) {
    const { DesktopRenderer: messages } = JSON.parse(await readFile(new URL(`../../../messages/${locale}.json`, import.meta.url), 'utf8'))
    for (const reason of ['network', 'server']) {
      const window = new Window()
      try {
        window.document.body.innerHTML = html.match(/<body>([\s\S]*?)<script>/)[1]
        runInNewContext(script, {
          document: window.document, navigator: { language: locale }, URLSearchParams,
          location: { search: `?reason=${reason}&app=${encodeURIComponent('https://example.invalid/mikka')}` },
          setInterval() { assert.fail('Offline copy must not add a timer or background read') },
        })
        const document = window.document
        assert.equal(document.getElementById('title').textContent, messages[`${reason}Unavailable`])
        assert.equal(document.getElementById('status').textContent, messages.offlineHint)
        assert.equal(document.getElementById('retry').textContent, messages.retry)
        assert.equal(document.getElementById('icon-network').hasAttribute('hidden'), reason !== 'network')
        assert.equal(document.getElementById('icon-server').hasAttribute('hidden'), reason !== 'server')
        document.getElementById('retry').dispatchEvent(new window.Event('click'))
        assert.equal(document.getElementById('status').textContent, messages.reconnecting)
      } finally { await window.happyDOM.close() }
    }
  }
})

test('desktop offline.html and update.html do not hardcode zh-CN and honor ?lang=', async () => {
  const [offlineHtml, updateHtml] = await Promise.all([
    readFile(new URL('../src/offline.html', import.meta.url), 'utf8'),
    readFile(new URL('../src/update.html', import.meta.url), 'utf8'),
  ])
  assert.doesNotMatch(offlineHtml, /<html\s+lang="zh-CN"/i)
  assert.doesNotMatch(updateHtml, /<html\s+lang="zh-CN"/i)
  assert.doesNotMatch(offlineHtml, /<h1 id="title">[^<]+<\/h1>/)
  assert.doesNotMatch(offlineHtml, /<a id="retry" href="#">[^<]+<\/a>/)

  const offlineScript = /<script>([\s\S]*?)<\/script>/.exec(offlineHtml)?.[1]
  const updateScript = /<script>([\s\S]*?)<\/script>/.exec(updateHtml)?.[1]
  assert.ok(offlineScript && updateScript)

  for (const [queryLang, expectedLang] of [['en', 'en'], ['zh-CN', 'zh-CN']]) {
    const win = new Window()
    try {
      win.document.body.innerHTML = offlineHtml.match(/<body>([\s\S]*?)<script>/)[1]
      runInNewContext(offlineScript, {
        document: win.document, navigator: { language: 'fr-FR' }, URLSearchParams,
        location: { search: `?reason=server&lang=${queryLang}&app=${encodeURIComponent('https://example.invalid/mikka')}` },
      })
      assert.equal(win.document.documentElement.lang, expectedLang)
    } finally { await win.happyDOM.close() }

    const updateWin = new Window()
    try {
      updateWin.document.body.innerHTML = updateHtml.match(/<body>([\s\S]*?)<script>/)[1]
      runInNewContext(updateScript, {
        window: updateWin, document: updateWin.document, navigator: { language: 'fr-FR' }, URLSearchParams,
        location: { search: `?lang=${queryLang}`, hash: '' },
        history: { replaceState() {} },
      })
      assert.equal(updateWin.document.documentElement.lang, expectedLang)
    } finally { await updateWin.happyDOM.close() }
  }
})

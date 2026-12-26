import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

const events: string[] = []
const started = Promise.withResolvers<void>()
const release = Promise.withResolvers<void>()
mock.module(new URL('../chat-drafts.ts', import.meta.url).href, { namedExports: { clearChatDrafts: () => { events.push('drafts-cleared') } } })
mock.module(new URL('./persistent-cache.ts', import.meta.url).href, { namedExports: {
  clearPersistentReadCaches: async () => {
    events.push('cache-clear-start')
    started.resolve()
    await release.promise
    events.push('cache-clear-finished')
  },
} })

test('site logout cleanup on the installed bridge finishes before notifying new session readers', async () => {
  const { installWebServerTransport } = await import('../web-connection/browser')
  const target = { location: new URL('https://site.test/mikka'), fetch: () => assert.fail('unexpected request') } as unknown as Window
  installWebServerTransport(target)
  const transport = Reflect.get(target, Symbol.for('mikka.web.server-transport'))
  transport.subscribe(() => events.push('session-changed'))
  await assert.rejects(transport.switchServer('https://unknown.test/mikka'), /web_connection_sign_in_required/)
  assert.deepEqual(events, [], 'a rejected transition keeps the current session intact')
  let settled = false
  const pending = transport.switchServer(null).then(() => { settled = true })
  await started.promise
  assert.deepEqual(events, ['drafts-cleared', 'cache-clear-start'])
  assert.equal(settled, false)
  release.resolve()
  await pending
  assert.deepEqual(events, ['drafts-cleared', 'cache-clear-start', 'cache-clear-finished', 'session-changed'])
})

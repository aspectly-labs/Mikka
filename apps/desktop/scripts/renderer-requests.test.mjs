import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { HOLE, rendererModules, rendererRequests } from './renderer-requests.mjs'

// The call shapes Mikka Desktop 2026.10000.1939 failed on: none of them names its
// route at a `fetch`, so the earlier scan read none of them.
const files = {
  '.hosted-ui/apps/web/src/main.tsx': "import './settings'\nimport './rail'\nimport { lazy } from 'react'\nexport const Page = lazy(() => import('./lazy'))\n",
  // A settings read builds its URL from its argument (lib/settings-read.ts).
  'lib/settings-read.ts': "import { withBasePath } from '@/lib/base-path'\nexport async function settingsRead(read, query = {}) {\n  const params = new URLSearchParams(query)\n  const search = params.size ? `?${params}` : ''\n  return fetch(withBasePath(`/api/settings/${read}${search}`), { cache: 'no-store' })\n}\n",
  'lib/base-path.ts': 'export const withBasePath = path => path\n',
  // A pass-through helper imported from another module, with the method as an argument.
  '.hosted-ui/apps/web/src/lib/send.ts': "export function send(url, method, body) { return fetch(url, { method, body: JSON.stringify(body) }) }\nexport const fetchSettingsData = url => fetch(url).then(response => response.json())\n",
  '.hosted-ui/apps/web/src/settings.tsx': [
    "import { settingsRead } from '@/lib/settings-read'",
    "import { send, fetchSettingsData as read } from './lib/send'",
    "export const a = () => settingsRead('issue-states')",
    "export const b = id => read(`/api/workspaces/${encodeURIComponent(id)}/task-labels`)",
    "export const c = (id, label) => send(`/api/workspaces/${id}/task-labels/${label}`, 'PATCH', {})",
    "export const d = (bot, id) => send(bot ? `/api/mobile/bots/${id}` : `/api/mobile/groups/${id}`, 'PATCH', {})",
    "export const e = () => <a href=\"/api/integrations/github/install\">install</a>",
    '',
  ].join('\n'),
  // A URL kept in a variable and handed to a module-local reader (crew-rail.tsx).
  '.hosted-ui/apps/web/src/rail.tsx': [
    "async function readJson(url) { const response = await fetch(url); return response.json() }",
    'export function Rail({ workspaceId, useSWR }) {',
    '  const key = `/api/coordinator/overview?workspaceId=${workspaceId}`',
    '  return useSWR(key, url => readJson(url))',
    '}',
    "export const catalogPath = query => query ? `/api/billing/catalog?${query}` : '/api/billing/catalog'",
    '',
  ].join('\n'),
  '.hosted-ui/apps/web/src/lazy.tsx': "export default () => fetch('/api/threads/shared/' + 'x', { method: 'GET' })\n",
  // Never bundled: nothing imports it.
  '.hosted-ui/apps/web/src/unused.tsx': "export const x = () => fetch('/api/unused')\n",
}

test('the scan follows the renderer graph and the helpers between a route and its fetch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'renderer-requests-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, source] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), source)
  }
  const modules = rendererModules(root)
  assert.ok(modules.has('.hosted-ui/apps/web/src/lazy.tsx'), 'lazy imports are part of the graph')
  assert.ok(!modules.has('.hosted-ui/apps/web/src/unused.tsx'), 'modules nothing imports are not')
  const sites = new Map([...rendererRequests(modules).values()].map(site => [site.path.replaceAll(HOLE, '*'), site]))
  const methods = path => [...(sites.get(path)?.methods ?? [])].sort()
  assert.deepEqual(methods('/api/settings/issue-states'), ['GET'])
  assert.deepEqual(methods('/api/workspaces/*/task-labels'), ['GET'])
  assert.deepEqual(methods('/api/workspaces/*/task-labels/*'), ['PATCH'])
  assert.deepEqual(methods('/api/mobile/bots/*'), ['PATCH'])
  assert.deepEqual(methods('/api/mobile/groups/*'), ['PATCH'])
  assert.deepEqual(methods('/api/coordinator/overview'), ['GET'])
  // The key reaches the reader through SWR: its fetcher reads it with GET, and the route must serve that.
  assert.equal(sites.get('/api/coordinator/overview').bare, false)
  assert.equal(sites.get('/api/billing/catalog').bare, true, 'a returned path is a bare literal')
  assert.ok(!sites.has('/api/integrations/github/install'), 'links never reach the main process')
  assert.ok(!sites.has('/api/unused'))
})

test('workspace imports, relative REST helpers and platform RPCs match the two renderer graphs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'renderer-requests-client-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const modules = {
    'apps/frontend/src/web/runtime.ts': "fetch('/api/version')",
    '.hosted-ui/apps/web/src/main.tsx': "import '@mikka/patterns'",
    '.hosted-ui/packages/patterns/src/index.ts': "import '@mikka/ui'; import '@mikka/client'",
    '.hosted-ui/packages/ui/src/index.ts': 'export {}',
    '.hosted-ui/packages/client/src/index.ts': `
      import { rest as read, restOrNull, fetchApi, request } from './transport'
      const instructionsPath = (a, b) => 'workspaces/' + encodeURIComponent(a) + '/environments/' + encodeURIComponent(b) + '/instructions'
      read(schema, instructionsPath(a, b))
      read(schema, instructionsPath(a, b), { method: 'PATCH', body: data })
      const PULLS = 'integrations/github/repositories/pulls/'
      function pullPost(schema, path, body) { return fetchApi(PULLS + path, { body }) }
      pullPost(schema, 'review', data)
      pullPost(schema, 'threads/reply', data)
      read(schema, PULLS + 'detail?' + params)
      request('skills', { method: 'DELETE', body: data })
      request(condition ? 'auth/sign-up/email' : 'auth/sign-in/email', { body: data })
      restOrNull(schema, 'factory/tasks/' + encodeURIComponent(id) + '/activity')
    `,
    '.hosted-ui/packages/client/src/transport.ts': `
      export function fetchApi(path, options) {
        const endpoint = native && path === 'rpc' ? 'desktop/rpc' : path
        return fetch('/mikka/api/' + endpoint, options)
      }
      export function request(path, options) { return fetchApi(path, options) }
      export function rest(schema, path, options) { return request(path, options) }
      export function restOrNull(schema, path, options) { return rest(schema, path, options) }
      export function rpc(action, args) { return request('rpc', { body: { version: 1, action, args } }) }
    `,
  }
  for (const [path, source] of Object.entries(modules)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), source)
  }
  for (const target of ['desktop', 'web']) {
    const graph = rendererModules(root, { target })
    assert.ok(graph.has('.hosted-ui/packages/ui/src/index.ts'))
    const sites = rendererRequests(graph)
    const methods = route => [...(sites.get('/api/' + route.replaceAll('*', HOLE))?.methods ?? [])].sort()
    assert.deepEqual(methods('workspaces/*/environments/*/instructions'), ['GET', 'PATCH'])
    assert.deepEqual(methods('skills'), ['DELETE'])
    assert.deepEqual(methods('factory/tasks/*/activity'), ['GET'])
    assert.deepEqual(methods('auth/sign-in/email'), ['POST'])
    assert.deepEqual(methods('auth/sign-up/email'), ['POST'])
    assert.deepEqual(methods('integrations/github/repositories/pulls/detail'), ['GET'])
    assert.deepEqual(methods('integrations/github/repositories/pulls/review'), ['POST'])
    assert.deepEqual(methods('integrations/github/repositories/pulls/threads/reply'), ['POST'])
    assert.deepEqual(methods('rpc'), target === 'web' ? ['POST'] : [])
    assert.deepEqual(methods('desktop/rpc'), target === 'desktop' ? ['POST'] : [])
    assert.deepEqual(methods('version'), target === 'web' ? ['GET'] : [])
  }
  const transport = '.hosted-ui/packages/client/src/transport.ts'
  await writeFile(join(root, transport), modules[transport].replace('desktop/rpc', 'desktop/renamed'))
  const changed = rendererRequests(rendererModules(root))
  assert.deepEqual([...changed.get('/api/desktop/renamed').methods], ['POST'])
  assert.ok(!changed.has('/api/desktop/rpc'))
})

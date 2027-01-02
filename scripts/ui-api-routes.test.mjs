// Every API route the official UI requests must exist on the server, with the
// method the UI sends: a contract between the UI checkout (.hosted-ui) and this
// repository's route table (apps/api/generated/routes.json). A route renamed or
// removed on one side shows here instead of as a 404 in the web and desktop apps.
//
// The scan (apps/desktop/scripts/renderer-requests.mjs) walks each build's real
// module graph and follows request helpers across modules. Without the UI
// checkout there is nothing to scan: that skips in a public-only checkout and
// fails wherever CI pairs the two (the desktop release and paired CI
// set MIKKA_REQUIRE_OFFICIAL_UI=1), so the contract cannot pass by skipping.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { HOLE, rendererModules, rendererRequests } from '@mikka/desktop/scripts/renderer-requests'
import { CLIENT_FLAG_KEYS } from '../lib/feature-flags.ts'
import { needsOfficialUi as skip, officialCheckout as overlay, repository } from './official-ui-tree.mjs'
import { loadDesktopRpcContract, readRegistryActions, scanRendererRpcCalls, unmatchedRpcCalls } from './ui-rpc-contract.mjs'
import ts from 'typescript'

/**
 * `/api/…` paths the UI names that this server does not serve, each with the
 * reason. Everything else the UI names must be a route the server has.
 */
const UNSERVED = {}

const UUID = '84c182d1-661c-461b-bca2-10410cb646d4'
const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const routes = JSON.parse(readFileSync(join(repository, 'apps/api/generated/routes.json'), 'utf8')).routes
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** The server's own matching order and patterns (apps/api/src/routes.ts). */
const matchers = routes.map(route => ({
  route,
  pattern: new RegExp(`^${route.template.split('/').map(segment => (segment.startsWith('[[...') ? '(.*)' : segment.startsWith('[...') ? '(.+)' : segment.startsWith('[') ? '([^/]+)' : escape(segment))).join('/').replace('/(.*)', '(?:/(.*))?')}$`),
}))
const serving = path => matchers.find(matcher => matcher.pattern.test(path))?.route
const catchAllBasePrefix = path => routes.some(route => route.template.startsWith(`${path}/[...`))

/** The keys of an object literal `const <name> = {…}` in a route's source, one per line at two spaces. */
function literalKeys(file, name) {
  const source = readFileSync(join(repository, file), 'utf8')
  const start = source.search(new RegExp(`\\bconst ${name}\\b[^\\n]*= \\{$`, 'm'))
  assert.ok(start >= 0, `${file} has no const ${name} = {…}`)
  const body = source.slice(start, source.indexOf('\n}', start))
  return new Set([...body.matchAll(/^ {2}(?:'([^']+)'|([A-Za-z][\w-]*))\s*:/gm)].map(match => match[1] ?? match[2]))
}

/**
 * Routes whose one handler dispatches on a path segment: the route table has
 * `/api/settings/[read]`, but only the reads its READS table names exist, so
 * `/api/settings/issue-statez` must fail here rather than 404 in the app.
 * The catch-alls (`/api/auth/[...all]` is Better Auth's router,
 * `/api/agents/[...path]` Eve's) dispatch in their libraries and are not
 * checked below their base path.
 */
const DISPATCHED = {
  '/api/settings/[read]': { segment: 3, values: literalKeys('app/api/settings/[read]/route.ts', 'READS') },
}
/** Whether a sample of the UI's path names something the route serves. A hole in the dispatched segment cannot be checked. */
function dispatches(path, sample, route) {
  const dispatch = DISPATCHED[route.template]
  if (!dispatch) return true
  return path.split('/')[dispatch.segment] === HOLE || dispatch.values.has(sample.split('/')[dispatch.segment])
}

/** The routes a path with holes could name: same depth, every literal segment equal. */
function matching(path) {
  const parts = path.split('/')
  return routes.filter(route => {
    const candidate = route.template.split('/')
    return candidate.length === parts.length && candidate.every((segment, index) => parts[index] === HOLE || segment === parts[index] || segment.startsWith('['))
  })
}

/** Values for each hole: the literal segments the routes it could name put there, then plain ids. */
function samples(path) {
  const parts = path.split('/')
  const near = matching(path)
  let paths = [parts]
  for (const [index, part] of parts.entries()) {
    if (part !== HOLE) continue
    const literals = near.map(route => route.template.split('/')[index]).filter(segment => !segment.startsWith('['))
    const candidates = [...new Set([...literals, UUID, ULID, `vol_${ULID}`, `vver_${ULID}`, 'a'.repeat(64), '1', 'abc123'])]
    paths = paths.flatMap(current => candidates.map(value => current.map((segment, at) => (at === index ? value : segment)))).slice(0, 2000)
  }
  return paths.map(segments => segments.join('/'))
}

/** Only a hole that fills a whole segment says which route the path becomes. */
const checkable = path => !path.endsWith('/') && path.split('/').every((part, index) => !part.includes(HOLE) || (part === HOLE && index > 0))
const key = path => path.replaceAll(HOLE, '*')
const described = path => path.replaceAll(HOLE, '${…}')

const graphs = new Map()
function modules(target) {
  if (!graphs.has(target)) {
    const graph = rendererModules(repository, { overlay, target })
    graphs.set(target, { graph, sites: rendererRequests(graph) })
  }
  return graphs.get(target)
}

let rpcContractPromise
const rpcContract = () => (rpcContractPromise ??= loadDesktopRpcContract(repository))

/** What the server does not serve of the requests the scan found. */
function unserved(sites) {
  const missing = []
  for (const site of sites) {
    if (!checkable(site.path) || (site.bare && (UNSERVED[key(site.path)] !== undefined || catchAllBasePrefix(site.path)))) continue
    const served = samples(site.path).map(sample => [sample, serving(sample)]).filter(([sample, route]) => route && dispatches(site.path, sample, route)).map(([, route]) => route)
    const where = `(${[...site.files].join(', ')})`
    if (!served.length) { missing.push(`${site.bare ? 'ANY' : [...site.methods].join('|')} ${described(site.path)}: no route ${where}`); continue }
    // A literal seen outside any request (a `…Path()` result, an endpoint
    // constant) names a route but not its method. A SWR key is not bare: the
    // scan records it as the GET its fetcher sends, so its method is checked.
    if (site.bare) continue
    const methods = new Set(served.flatMap(route => route.methods.includes('GET') ? [...route.methods, 'HEAD'] : route.methods))
    for (const method of site.methods) if (!methods.has(method)) missing.push(`${method} ${described(site.path)}: the route has ${[...methods].join(', ')} ${where}`)
  }
  return missing
}

for (const target of ['desktop', 'web']) {
  test(`every API route the ${target} UI requests exists on the server with its method`, { skip }, () => {
    assert.deepEqual(unserved(modules(target).sites.values()), [], 'the UI requests these, but the server does not serve them: fix the UI or the route, or record in UNSERVED why the server does not serve it')
  })

  test(`every desktop RPC call in the ${target} UI invokes a registered action with an accepted argument count`, { skip }, async () => {
    const contract = await rpcContract()
    const calls = scanRendererRpcCalls(modules(target).graph)
    assert.ok(calls.length > 0, `expected desktop RPC calls in ${target} renderer graph`)
    assert.deepEqual(
      unmatchedRpcCalls(calls, contract),
      [],
      'the UI invokes RPC actions or argument counts rejected by lib/desktop-rpc/schemas.ts / registry.ts',
    )
  })
}

test('a parameter-dispatched route serves only the values its handler names', () => {
  // Needs no UI checkout: the check itself, on requests written here.
  const reads = DISPATCHED['/api/settings/[read]'].values
  for (const read of ['issue-states', 'activity', 'issue-prefix', 'audit']) assert.ok(reads.has(read), read)
  assert.equal(reads.has('personal'), false, 'personal is its own route, not a READS entry')
  const site = (path, method = 'GET', bare = false) => ({ path, methods: new Set([method]), files: new Set(['test']), bare })
  assert.deepEqual(unserved([site('/api/settings/issue-states'), site('/api/settings/personal', 'PATCH'), site(`/api/settings/${HOLE}`), site('/api/agents', 'GET', true)]), [])
  assert.deepEqual(unserved([site('/api/agents', 'GET', false)]), ['GET /api/agents: no route (test)'])
  assert.deepEqual(unserved([site('/api/settings/issue-statez')]), ['GET /api/settings/issue-statez: no route (test)'])
  assert.deepEqual(unserved([site('/api/settings/issue-states', 'POST')]), ['POST /api/settings/issue-states: the route has GET, HEAD (test)'])
})

test('a SWR key is a GET the route must serve, not just a route that exists', () => {
  // Needs no UI checkout: the scan and the check, on a module written here.
  const writeOnly = routes.find(route => !route.methods.includes('GET') && !route.template.includes('['))
  assert.ok(writeOnly, 'the route table has a static route without GET')
  const source = [
    "import useSWR from 'swr'",
    "export function A({ on }: { on: boolean }) { useSWR(on ? '/api/settings/issue-states' : null, fetcher); useSWR(`" + writeOnly.template + "`, fetcher); return null }",
    "const endpoint = { path: '/api/settings/activity' }",
  ].join('\n')
  const ast = ts.createSourceFile('fixture.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const sites = rendererRequests(new Map([['fixture.tsx', { name: 'fixture.tsx', path: 'fixture.tsx', source, ast, imports: new Map() }]]))
  assert.deepEqual([...sites.values()].map(site => [site.path, [...site.methods], site.bare]), [
    ['/api/settings/issue-states', ['GET'], false], [writeOnly.template, ['GET'], false], ['/api/settings/activity', ['GET'], true],
  ])
  assert.deepEqual(unserved(sites.values()), [`GET ${writeOnly.template}: the route has ${writeOnly.methods.join(', ')} (fixture.tsx)`])
})

test('the desktop RPC contract rejects unknown actions, unregistered handlers, and invalid argument arities', async () => {
  // Needs no UI checkout: validates both schema/registry parity and negative AST cases.
  const contract = await rpcContract()
  const missingHandlers = Object.keys(contract.schemas).filter(name => !contract.registryActions.has(name))
  assert.deepEqual(missingHandlers, [], 'every desktopActionSchemas entry must have a handler in lib/desktop-rpc/registry.ts')

  const fixtureGraph = source => {
    const ast = ts.createSourceFile('fixture-client.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    return new Map([['fixture-client.ts', {
      name: 'fixture-client.ts',
      path: 'fixture-client.ts',
      source,
      ast,
      imports: new Map([['./transport', 'packages/client/src/transport.ts']]),
    }]])
  }

  // Valid calls across zero-arg, optional trailing args, z.union, conditional tuples, spread, and readBatch.
  const validSource = [
    "import { rpc, mutateRpc } from './transport'",
    "export function ok(id: string, ws?: string, flag?: boolean, extra?: unknown[]) {",
    "  rpc(s, 'desktop.session', [])",
    "  rpc(s, 'usage.getUsage', [])",
    "  rpc(s, 'usage.getUsage', ['2027-01'])",
    "  rpc(s, 'usage.getUsage', ['2027-01', ws])",
    "  rpc(s, 'agents.pollIssueThreads', [id])",
    "  rpc(s, 'environments.listEnvironments', [])",
    "  rpc(s, 'environments.listEnvironments', [id])",
    "  mutateRpc(s, 'artifacts.shareArtifact', flag ? [id, 'link'] : [id])",
    "  rpc(s, 'agents.getThreadChanges', [...(extra ?? [])])",
    "  rpc(s, 'desktop.readBatch', [[{ action: 'desktop.session', args: [] }, { action: 'usage.getUsage', args: ['2027-01'] }]])",
    "}",
  ].join('\n')
  const validCalls = scanRendererRpcCalls(fixtureGraph(validSource))
  assert.equal(validCalls.length, 12)
  assert.deepEqual(unmatchedRpcCalls(validCalls, contract), [])

  // Negative cases must fail closed: unknown action, missing registry handler, too few args, too many args, retired 3-arg tuple, bad batch entry, unresolved action.
  const invalidSource = [
    "import { rpc as callRpc, mutateRpc } from './transport'",
    "export function bad(id: string, dynamicName: string) {",
    "  callRpc(s, 'agents.nonexistentAction', [id])",
    "  callRpc(s, 'desktop.session', [id])",
    "  callRpc(s, 'agents.getThreadChanges', [id])",
    "  callRpc(s, 'usage.getUsage', ['2027-01', id, 'extra'])",
    "  callRpc(s, 'agents.pollIssueThreads', [id, true])",
    "  callRpc(s, 'agents.pollIssueThreads', [id, true, {}])",
    "  callRpc(s, 'environments.listEnvironments', [id, 'extra'])",
    "  mutateRpc(s, dynamicName, [id])",
    "  callRpc(s, 'desktop.readBatch', [[{ action: 'desktop.session', args: [id] }, { action: 'agents.unknownBatch', args: [] }]])",
    "}",
  ].join('\n')
  const failures = unmatchedRpcCalls(scanRendererRpcCalls(fixtureGraph(invalidSource)), contract)
  assert.equal(failures.length, 10, `expected 10 failures, got:\n${failures.join('\n')}`)
  assert.ok(failures.some(msg => msg.includes("unknown RPC action 'agents.nonexistentAction'")))
  assert.ok(failures.some(msg => msg.includes("'desktop.session' called with 1 arg(s); schema accepts 0")))
  assert.ok(failures.some(msg => msg.includes("'agents.getThreadChanges' called with 1 arg(s); schema accepts 2")))
  assert.ok(failures.some(msg => msg.includes("'usage.getUsage' called with 3 arg(s); schema accepts 0..2")))
  assert.ok(failures.some(msg => msg.includes("'agents.pollIssueThreads' called with 2 arg(s); schema accepts 1")))
  assert.ok(failures.some(msg => msg.includes("'agents.pollIssueThreads' called with 3 arg(s); schema accepts 1")))
  assert.ok(failures.some(msg => msg.includes("'environments.listEnvironments' called with 2 arg(s); schema accepts 0 | 1")))
  assert.ok(failures.some(msg => msg.includes('could not be resolved statically')))
  assert.ok(failures.some(msg => msg.includes("unknown RPC action 'agents.unknownBatch'")))

  // Missing handler in registry fails even when present in schemas.
  const strippedRegistry = new Set(contract.registryActions)
  strippedRegistry.delete('desktop.session')
  const regFailures = unmatchedRpcCalls(
    scanRendererRpcCalls(fixtureGraph("import { rpc } from './transport'\nrpc(s, 'desktop.session', [])")),
    { schemas: contract.schemas, registryActions: strippedRegistry },
  )
  assert.equal(regFailures.length, 1)
  assert.match(regFailures[0], /unregistered RPC action 'desktop\.session'/)

  // Sibling-scope const bindings must never leak across functions, and parameter/let shadowing must stop upward lookup.
  const siblingScopeSource = [
    "import { rpc } from './transport'",
    "function sibling() { const args = [1, 2, 3]; const action = 'desktop.session'; return [args, action] }",
    "export function dynamicArgsCaller(args: unknown[]) { return rpc(s, 'desktop.session', args) }",
    "export function dynamicActionCaller(action: string) { return rpc(s, action, []) }",
    "export function shadowedLetCaller(dynamicAction: string) {",
    "  const action = 'desktop.session'",
    "  { let action = dynamicAction; return rpc(s, action, []) }",
    "}",
  ].join('\n')
  const siblingFailures = unmatchedRpcCalls(scanRendererRpcCalls(fixtureGraph(siblingScopeSource)), contract)
  assert.equal(siblingFailures.length, 2, `expected 2 unresolved-action failures without sibling args leak, got:\n${siblingFailures.join('\n')}`)
  assert.ok(siblingFailures.every(msg => msg.includes('could not be resolved statically')))

  // Shorthand `{ action, args }` entries inside desktop.readBatch must be extracted and validated.
  const shorthandBatchSource = [
    "import { rpc } from './transport'",
    "export function badShorthand() {",
    "  const action = 'agents.nonexistent'",
    "  const args = [1]",
    "  rpc(s, 'desktop.readBatch', [[{ action, args }]])",
    "}",
    "export function badShorthandArity() {",
    "  const action = 'desktop.session'",
    "  const args = [1]",
    "  rpc(s, 'desktop.readBatch', [[{ action, args }]])",
    "}",
  ].join('\n')
  const shorthandFailures = unmatchedRpcCalls(scanRendererRpcCalls(fixtureGraph(shorthandBatchSource)), contract)
  assert.equal(shorthandFailures.length, 2, `expected 2 shorthand readBatch failures, got:\n${shorthandFailures.join('\n')}`)
  assert.ok(shorthandFailures.some(msg => msg.includes("unknown RPC action 'agents.nonexistent'")))
  assert.ok(shorthandFailures.some(msg => msg.includes("'desktop.session' called with 1 arg(s); schema accepts 0")))

  // Readonly tuple schemas unwrap cleanly for arity checks.
  const readonlyContract = {
    schemas: { 'demo.ping': z.tuple([z.string()]).readonly() },
    registryActions: new Set(['demo.ping']),
  }
  const readonlyCalls = scanRendererRpcCalls(fixtureGraph([
    "import { rpc } from './transport'",
    "rpc(s, 'demo.ping', ['ok'])",
    "rpc(s, 'demo.ping', [])",
    "rpc(s, 'demo.ping', ['a', 'b'])",
  ].join('\n')))
  const readonlyFailures = unmatchedRpcCalls(readonlyCalls, readonlyContract)
  assert.equal(readonlyFailures.length, 2)
  assert.ok(readonlyFailures.some(msg => msg.includes('called with 0 arg(s); schema accepts 1')))
  assert.ok(readonlyFailures.some(msg => msg.includes('called with 2 arg(s); schema accepts 1')))

  // Directory module imports (`@/app/actions/dir` -> `app/actions/dir/index.ts`) must not throw EISDIR.
  const tempRoot = mkdtempSync(join(tmpdir(), 'ui-rpc-dir-import-'))
  try {
    mkdirSync(join(tempRoot, 'lib/desktop-rpc'), { recursive: true })
    mkdirSync(join(tempRoot, 'app/actions/dir'), { recursive: true })
    writeFileSync(join(tempRoot, 'app/actions/dir/index.ts'), 'export async function ping() { return true }\n')
    writeFileSync(
      join(tempRoot, 'lib/desktop-rpc/registry.ts'),
      "import * as dir from '@/app/actions/dir'\nconst modules = { dir }\n",
    )
    const actions = readRegistryActions(tempRoot)
    assert.ok(actions.has('dir.ping'), 'directory index.ts export should resolve without EISDIR')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('the recorded literals are still in the UI', { skip }, () => {
  const named = new Set(['desktop', 'web'].flatMap(target => [...modules(target).sites.keys()].map(key)))
  assert.deepEqual(Object.keys(UNSERVED).filter(path => !named.has(path)), [], 'stale UNSERVED entries')
})

test('the scan sees the requests whose drift shipped before, including calls through shared helpers', { skip }, () => {
  // Guards the scan itself: a broken walk would make the rules above pass for the wrong reason.
  const named = new Set([...modules('desktop').sites.keys()].map(key))
  const expected = [
    '/api/workspace/switcher', '/api/auth/sign-in/email', '/api/auth/sign-up/email', '/api/settings/personal',
    '/api/factory/workers', '/api/factory/workers/*', '/api/factory/tasks/*/approval', '/api/threads/*/machine', '/api/integrations/github/repositories/pulls/detail',
    '/api/workspaces/*/environments/*/instructions', '/api/desktop/rpc',
  ]
  assert.ok(modules('web').sites.get('/api/rpc')?.methods.has('POST'))
  assert.deepEqual(expected.filter(path => !named.has(path)), [], 'missing from the scan')
})

test('every flag the desktop renderer reads is one its bootstrap carries', { skip }, () => {
  // The desktop renderer reads flags from its bootstrap snapshot (CLIENT_FLAG_KEYS); a flag missing there would
  // silently read as not loaded on the desktop while the web follows PostHog.
  const read = new Map()
  for (const module of modules('desktop').graph.values()) {
    const constants = new Map([...module.source.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*['"]([^'"]+)['"]/g)].map(match => [match[1], match[2]]))
    for (const match of module.source.matchAll(/\bpostHogFlag\(\s*(?:['"]([^'"]+)['"]|([A-Z][A-Z0-9_]*)\s*\))/g)) {
      const flag = match[1] ?? constants.get(match[2])
      if (flag) read.set(flag, module.name)
    }
  }
  // Not tied to one flag: the renderer may read none (the approval hint left with use-approval-live).
  assert.ok(modules('desktop').graph.size > 0, 'the scan walks the desktop renderer')
  assert.deepEqual([...read].filter(([flag]) => !CLIENT_FLAG_KEYS.includes(flag)).map(([flag, file]) => `${flag} (${file})`), [], 'add these to CLIENT_FLAG_KEYS in lib/feature-flags.ts')
})

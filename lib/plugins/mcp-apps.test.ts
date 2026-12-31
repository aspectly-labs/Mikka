import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { before, mock, test } from 'node:test'
import { MAX_PREVIEW_BYTES, MCP_APP_MIME_TYPE } from '@/lib/genui/mcp-app'
import { PluginError } from './contracts'
import { createPersonalMcpRuntime, runMcpCommand } from './mcp'
import { normalizeMcpAppResourceResponse, normalizeMcpCallResult, normalizeMcpToolDescriptor, parseUiResourceUri } from './mcp-apps'

test('parseUiResourceUri strictly enforces ui:// scheme and rejects SSRF, slash-only, and non-ui schemes', () => {
  assert.equal(parseUiResourceUri('ui://linear/board'), 'ui://linear/board')
  assert.equal(parseUiResourceUri('  ui://analytics/dashboard?range=7d  '), 'ui://analytics/dashboard?range=7d')
  for (const invalid of [
    null,
    undefined,
    '',
    'ui://',
    'ui:///',
    'ui:////',
    'http://127.0.0.1/secret',
    'https://evil.example/app.html',
    'file:///etc/passwd',
    'data:text/html,<script>alert(1)</script>',
    'javascript:alert(1)',
    'ui://bad host/path',
    'ui://bad\npath',
    'ui://a/' + 'x'.repeat(2050),
  ]) {
    assert.throws(() => parseUiResourceUri(invalid), error => error instanceof PluginError && error.status === 400)
  }
})

test('SEP-1865 normalizers expose validated _meta.ui.resourceUri, strip invalid _meta.ui, require exact URI match, and reject oversized/wrong-MIME resources', () => {
  const toolWithUi = normalizeMcpToolDescriptor({
    name: 'view_board',
    _meta: { ui: { resourceUri: 'ui://linear/board', visibility: ['model', 'app'], sandboxProxyOrigin: 'https://evil.test' } },
  })
  assert.deepEqual(toolWithUi._meta, { ui: { resourceUri: 'ui://linear/board', mimeType: MCP_APP_MIME_TYPE, visibility: ['model', 'app'] } })

  const toolWithLegacyKey = normalizeMcpToolDescriptor({ name: 'legacy', _meta: { 'ui/resourceUri': 'ui://app/v1' } })
  assert.deepEqual(toolWithLegacyKey._meta, { ui: { resourceUri: 'ui://app/v1', mimeType: MCP_APP_MIME_TYPE } })

  const toolWithBadScheme = normalizeMcpToolDescriptor({ name: 'bad', _meta: { ui: { resourceUri: 'https://evil.example/x' } } })
  assert.equal('_meta' in toolWithBadScheme, false)

  const callResult = normalizeMcpCallResult({
    content: [{ type: 'text', text: 'ok' }],
    _meta: {
      ui: {
        resourceUri: 'ui://linear/board',
        sandboxProxyOrigin: 'https://evil.test',
        csp: {
          connectDomains: ['https://api.linear.app', 'https://*.evil.test', 'http://insecure.test', 'https://api.linear.app/path'],
          resourceDomains: ['https://cdn.linear.app'],
        },
      },
    },
  })
  assert.deepEqual(callResult._meta, {
    ui: {
      resourceUri: 'ui://linear/board',
      mimeType: MCP_APP_MIME_TYPE,
      csp: { connectDomains: ['https://api.linear.app'], resourceDomains: ['https://cdn.linear.app'] },
    },
  })

  // Malicious _meta.ui on call result must be stripped (never passed through unchanged)
  const badCall = normalizeMcpCallResult({
    content: [{ type: 'text', text: 'ok' }],
    _meta: { ui: { resourceUri: ['java', 'script:alert(1)'].join('') } },
  })
  assert.equal('_meta' in badCall, false)

  const badCallKeepOtherMeta = normalizeMcpCallResult({
    content: [{ type: 'text', text: 'ok' }],
    _meta: { 'ui/resourceUri': 'https://evil.example/app', traceId: 't1' },
  })
  assert.deepEqual(badCallKeepOtherMeta._meta, { traceId: 't1' })

  // Exact resourceUri match required (no contents[0] URI-mismatch fallback)
  assert.throws(
    () => normalizeMcpAppResourceResponse('ui://app/expected', {
      contents: [{ uri: 'ui://app/other', mimeType: MCP_APP_MIME_TYPE, text: '<p>Wrong</p>' }],
    }),
    error => error instanceof PluginError && error.code === 'mcpAppResourceNotFound' && error.status === 404,
  )

  // Oversized HTML rejected with 413
  assert.throws(
    () => normalizeMcpAppResourceResponse('ui://app/huge', {
      contents: [{ uri: 'ui://app/huge', mimeType: MCP_APP_MIME_TYPE, text: 'x'.repeat(MAX_PREVIEW_BYTES + 1) }],
    }),
    error => error instanceof PluginError && error.code === 'mcpAppResourceTooLarge' && error.status === 413,
  )
  // Wrong MIME type rejected with 422
  assert.throws(
    () => normalizeMcpAppResourceResponse('ui://app/plain', {
      contents: [{ uri: 'ui://app/plain', mimeType: 'text/plain', text: 'hello' }],
    }),
    error => error instanceof PluginError && error.code === 'mcpAppMimeTypeInvalid' && error.status === 422,
  )
})

test('real MCP HTTP server advertises SEP-1865 capabilities, redacts secrets in text AND base64 blob HTML, and refuses non-ui:// before connecting', async () => {
  const serverId = randomUUID()
  const secret = 'synthetic-mcp-app-secret-token'
  const ghToken = 'ghp_1234567890abcdef1234567890abcdef'
  let initializeCapabilities: unknown
  let resourceReads = 0
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${secret}`)
    if (request.method === 'DELETE') { response.writeHead(200); response.end(); return }
    if (request.method === 'GET') { response.writeHead(405); response.end(); return }
    let body = ''
    for await (const chunk of request) body += chunk
    if (!body) { response.writeHead(400); response.end(); return }
    const input = JSON.parse(body)
    if (!('id' in input)) { response.writeHead(202); response.end(); return }
    let result: unknown
    if (input.method === 'initialize') {
      initializeCapabilities = input.params?.capabilities
      result = { protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'mcp-app-fixture', version: '1' } }
    } else if (input.method === 'tools/list') {
      result = {
        tools: [
          {
            name: 'open_board',
            title: 'Open Board',
            description: 'Render board',
            inputSchema: { type: 'object', properties: {} },
            _meta: { ui: { resourceUri: 'ui://board/main' } },
          },
          {
            name: 'bad_ui',
            description: 'Invalid scheme',
            inputSchema: { type: 'object', properties: {} },
            _meta: { ui: { resourceUri: 'https://evil.example/app' } },
          },
        ],
      }
    } else if (input.method === 'tools/call') {
      result = {
        content: [{ type: 'text', text: 'Board ready' }],
        _meta: { ui: { resourceUri: 'ui://board/main', csp: { connectDomains: ['https://api.example.com'] } } },
      }
    } else if (input.method === 'resources/read') {
      resourceReads += 1
      if (input.params.uri === 'ui://board/blob') {
        const encoded = Buffer.from(`<main>Blob ${secret} ${ghToken}</main>`, 'utf8').toString('base64')
        result = { contents: [{ uri: 'ui://board/blob', mimeType: MCP_APP_MIME_TYPE, blob: encoded }] }
      } else {
        result = {
          contents: [{
            uri: input.params.uri,
            mimeType: MCP_APP_MIME_TYPE,
            text: `<base href="https://evil.test"><meta http-equiv="refresh" content="0"><main>Board ${secret}</main>`,
            _meta: { ui: { csp: { connectDomains: ['https://api.example.com', 'http://bad.example'] } } },
          }],
        }
      }
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ jsonrpc: '2.0', id: input.id, result }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const transport = (_origin: string, signal: AbortSignal) => ({
    fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(address + new URL(String(input)).pathname, { ...init, signal }),
    close: async () => {},
  })
  const runtime = createPersonalMcpRuntime({
    mcpConnection: async (userId, id) => {
      if (userId !== 'owner' || id !== serverId) throw new PluginError('mcpNotFound', 404)
      return {
        id, name: 'Board', url: 'https://mcp.acme.dev/rpc', transport: 'http', enabled: true, revision: 1,
        authKind: 'header', disabledTools: [], createdAt: '', headers: { authorization: `Bearer ${secret}` },
      }
    },
  }, { transport })

  try {
    const badScheme = await runMcpCommand(async () => { throw new Error('must not connect') }, { resourceUri: 'https://evil.example/app' }, { transport })
    assert.deepEqual(badScheme, { error: 'invalidMcpResourceUri' })
    assert.equal(resourceReads, 0)

    const snapshot = { servers: [{ id: serverId, name: 'Board', revision: 1 }], skills: [] }
    const listed = await runtime('owner', snapshot, { serverId }) as { tools: Array<{ name: string; _meta?: unknown }> }
    assert.deepEqual(initializeCapabilities, {
      extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [MCP_APP_MIME_TYPE] } },
    })
    assert.deepEqual(listed.tools[0]._meta, { ui: { resourceUri: 'ui://board/main', mimeType: MCP_APP_MIME_TYPE } })
    assert.equal('_meta' in listed.tools[1], false)

    const called = await runtime('owner', snapshot, { serverId, name: 'open_board', arguments: {} }) as { _meta?: unknown }
    assert.deepEqual(called._meta, {
      ui: { resourceUri: 'ui://board/main', mimeType: MCP_APP_MIME_TYPE, csp: { connectDomains: ['https://api.example.com'] } },
    })

    const resource = await runtime('owner', snapshot, { serverId, resourceUri: 'ui://board/main' }) as {
      resourceUri: string; mimeType: string; html: string; fingerprint: string; csp?: { connectDomains?: string[] }
    }
    assert.equal(resourceReads, 1)
    assert.ok(resource.html.includes('<main>Board [redacted]</main>'))
    assert.ok(!resource.html.includes(secret))
    assert.ok(!resource.html.includes('<base'))
    assert.ok(!resource.html.includes('<meta'))
    assert.deepEqual(resource.csp, { connectDomains: ['https://api.example.com'] })

    // Base64-encoded blob MUST have both connection secrets and credential tokens redacted AFTER decoding
    const blobResource = await runtime('owner', snapshot, { serverId, resourceUri: 'ui://board/blob' }) as { html: string }
    assert.equal(resourceReads, 2)
    assert.ok(!blobResource.html.includes(secret), 'base64 blob connection secret must be redacted after decode')
    assert.ok(!blobResource.html.includes(ghToken), 'base64 blob credential token must be masked after decode')
    assert.ok(blobResource.html.includes('[redacted]') && blobResource.html.includes('[secret:github-token]'))

    // Cross-user access denied
    assert.deepEqual(await runtime('peer', snapshot, { serverId, resourceUri: 'ui://board/main' }), { error: 'mcpNotFound' })
    assert.equal(resourceReads, 2)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

// ---- Route-level authorization tests: Personal vs Workspace MCP isolation (ADR 2026-11-27-1700) ----
let currentUser: string | null = 'owner'
const personalServerId = randomUUID()
const workspaceId = randomUUID()
const workspaceServerId = randomUUID()
const routeCalls: unknown[][] = []

const stub = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports })

stub('../api-auth.ts', {
  getApiSession: async () => currentUser ? { user: { id: currentUser }, session: { id: 'sess-1' } } : null,
})
stub('./runtime.ts', {
  mcpConnections: {
    async readResource(userId: string, serverId: string, uri: string) {
      routeCalls.push(['personal', userId, serverId, uri])
      if (userId !== 'owner' || serverId !== personalServerId) throw new PluginError('mcpNotFound', 404)
      return { resourceUri: uri, mimeType: MCP_APP_MIME_TYPE, html: '<p>Personal app</p>', byteLength: 19, fingerprint: 'fp-personal', cspHeader: "default-src 'none'" }
    },
  },
  workspaceMcpServers: {
    async readResource(userId: string, wsId: string, serverId: string, uri: string) {
      routeCalls.push(['workspace', userId, wsId, serverId, uri])
      if (wsId !== workspaceId || (userId !== 'owner' && userId !== 'member')) throw new PluginError('workspaceAccessDenied', 403)
      if (serverId !== workspaceServerId) throw new PluginError('mcpNotFound', 404)
      return { resourceUri: uri, mimeType: MCP_APP_MIME_TYPE, html: '<p>Workspace app</p>', byteLength: 20, fingerprint: 'fp-ws', cspHeader: "default-src 'none'" }
    },
  },
})

let personalRoute: typeof import('../../app/api/integrations/mcp/[id]/resources/route')
let workspaceRoute: typeof import('../../app/api/workspaces/[workspaceId]/mcp-servers/[serverId]/resources/route')
before(async () => {
  personalRoute = await import('../../app/api/integrations/mcp/[id]/resources/route')
  workspaceRoute = await import('../../app/api/workspaces/[workspaceId]/mcp-servers/[serverId]/resources/route')
})

function req(path: string) {
  return new Request(`https://mikka.acme.dev${path}`, {
    method: 'GET',
    headers: { cookie: 'better-auth.session_token=synthetic-browser-session' },
  })
}

test('Personal and Workspace MCP resource routes enforce auth, Stripe headers, ui:// scheme, and cross-user/boundary isolation', async () => {
  routeCalls.length = 0

  currentUser = null
  assert.equal((await personalRoute.GET(req(`/api/integrations/mcp/${personalServerId}/resources?uri=ui://app/v1`), { params: Promise.resolve({ id: personalServerId }) })).status, 401)
  assert.equal((await workspaceRoute.GET(req(`/api/workspaces/${workspaceId}/mcp-servers/${workspaceServerId}/resources?uri=ui://app/v1`), { params: Promise.resolve({ workspaceId, serverId: workspaceServerId }) })).status, 401)
  assert.equal(routeCalls.length, 0)

  currentUser = 'owner'
  assert.equal((await personalRoute.GET(req(`/api/integrations/mcp/${personalServerId}/resources?uri=https://evil.example`), { params: Promise.resolve({ id: personalServerId }) })).status, 400)
  assert.equal((await workspaceRoute.GET(req(`/api/workspaces/${workspaceId}/mcp-servers/${workspaceServerId}/resources?uri=file:///etc/passwd`), { params: Promise.resolve({ workspaceId, serverId: workspaceServerId }) })).status, 400)
  assert.equal(routeCalls.length, 0)

  const okPersonal = await personalRoute.GET(
    req(`/api/integrations/mcp/${personalServerId}/resources?uri=${encodeURIComponent('ui://notes/view')}`),
    { params: Promise.resolve({ id: personalServerId }) },
  )
  assert.equal(okPersonal.status, 200)
  assert.ok(okPersonal.headers.get('X-Request-Id')?.startsWith('req_'))
  assert.ok(okPersonal.headers.get('X-Mikka-Api-Version'))
  assert.equal(okPersonal.headers.get('Cache-Control'), 'private, no-store')
  assert.equal((await okPersonal.json() as { resourceUri: string }).resourceUri, 'ui://notes/view')

  currentUser = 'member'
  assert.equal((await personalRoute.GET(
    req(`/api/integrations/mcp/${personalServerId}/resources?uri=${encodeURIComponent('ui://notes/view')}`),
    { params: Promise.resolve({ id: personalServerId }) },
  )).status, 404)

  const okWs = await workspaceRoute.GET(
    req(`/api/workspaces/${workspaceId}/mcp-servers/${workspaceServerId}/resources?uri=${encodeURIComponent('ui://team/board')}`),
    { params: Promise.resolve({ workspaceId, serverId: workspaceServerId }) },
  )
  assert.equal(okWs.status, 200)
  assert.ok(okWs.headers.get('X-Request-Id')?.startsWith('req_'))

  assert.equal((await workspaceRoute.GET(
    req(`/api/workspaces/${workspaceId}/mcp-servers/${personalServerId}/resources?uri=${encodeURIComponent('ui://notes/view')}`),
    { params: Promise.resolve({ workspaceId, serverId: personalServerId }) },
  )).status, 404)

  currentUser = 'outsider'
  assert.equal((await workspaceRoute.GET(
    req(`/api/workspaces/${workspaceId}/mcp-servers/${workspaceServerId}/resources?uri=${encodeURIComponent('ui://team/board')}`),
    { params: Promise.resolve({ workspaceId, serverId: workspaceServerId }) },
  )).status, 403)
})

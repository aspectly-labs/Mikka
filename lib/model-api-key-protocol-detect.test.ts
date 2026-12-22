import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import {
  API_KEY_PROTOCOLS,
  apiKeyChatBaseUrl,
  apiKeyEndpoint,
  apiKeyHarnesses,
  customHeadersSchema,
  customModelsUrl,
  effectiveApiKeyProtocol,
  gatewayKeyHarnesses,
  liteLlmByokRoute,
  MAX_CUSTOM_HEADER_NAME_BYTES,
  MAX_CUSTOM_HEADER_VALUE_BYTES,
  MAX_CUSTOM_HEADERS,
  parseCustomHeaders,
} from './model-api-key-providers'
import { detectApiKeyProtocol, verifyApiKey } from './model-api-keys'
import { upstreamRequest } from './model-gateway/upstream'
import { desktopActionSchemas } from './desktop-rpc/schemas'

const fakeSecret = (label: string) => `test-${label}-${randomBytes(12).toString('hex')}`
const publicResolve = async () => ['93.184.216.34']

test('customModelsUrl builds protocol-appropriate endpoints for all 4 protocols', () => {
  assert.deepEqual([...API_KEY_PROTOCOLS], ['anthropic', 'openai', 'openai_responses', 'gemini'])
  assert.equal(customModelsUrl('https://api.example.com/v1/', 'openai'), 'https://api.example.com/v1/models')
  assert.equal(customModelsUrl('https://api.example.com/v1', 'openai_responses'), 'https://api.example.com/v1/models')
  assert.equal(customModelsUrl('https://anthropic.example.com/', 'anthropic'), 'https://anthropic.example.com/v1/models')
  assert.equal(customModelsUrl('https://anthropic.example.com/v1/', 'anthropic'), 'https://anthropic.example.com/v1/models')
  assert.equal(customModelsUrl('https://gemini.example.com/', 'gemini'), 'https://gemini.example.com/v1beta/models')
  assert.equal(customModelsUrl('https://gemini.example.com/v1beta/', 'gemini'), 'https://gemini.example.com/v1beta/models')
})

test('effectiveApiKeyProtocol and routing preserve legacy openai rows while supporting openai_responses and gemini', () => {
  assert.equal(effectiveApiKeyProtocol({ protocol: 'openai', responsesApi: true }), 'openai_responses')
  assert.equal(effectiveApiKeyProtocol({ protocol: 'openai', responsesApi: false }), 'openai')
  assert.equal(effectiveApiKeyProtocol({ protocol: 'openai_responses', responsesApi: true }), 'openai_responses')
  assert.equal(effectiveApiKeyProtocol({ protocol: 'anthropic', responsesApi: true }), 'anthropic')
  assert.equal(effectiveApiKeyProtocol({ protocol: 'gemini', responsesApi: true }), 'gemini')

  const responses = { provider: 'custom' as const, protocol: 'openai_responses' as const, baseUrl: 'https://resp.example.com/v1', responsesApi: true }
  assert.equal(apiKeyChatBaseUrl(responses), 'https://resp.example.com/v1')
  assert.deepEqual(apiKeyHarnesses(responses), ['codex'])
  assert.deepEqual(apiKeyEndpoint(responses, 'codex'), { protocol: 'openai_responses', baseUrl: 'https://resp.example.com/v1' })
  assert.deepEqual(gatewayKeyHarnesses(responses), ['claude_code', 'codex'])
  assert.deepEqual(liteLlmByokRoute(responses, 'codex'), { provider: 'openai', apiBase: 'https://resp.example.com/v1', chatCompletionsOnly: false })
  assert.deepEqual(liteLlmByokRoute(responses, 'claude_code'), { provider: 'openai', apiBase: 'https://resp.example.com/v1', chatCompletionsOnly: false })

  const gemini = { provider: 'custom' as const, protocol: 'gemini' as const, baseUrl: 'https://gemini.example.com', responsesApi: true }
  assert.equal(apiKeyChatBaseUrl(gemini), 'https://gemini.example.com')
  assert.deepEqual(apiKeyHarnesses(gemini), [])
  assert.equal(apiKeyEndpoint(gemini, 'claude_code'), null)
  assert.equal(apiKeyEndpoint(gemini, 'codex'), null)
  assert.deepEqual(gatewayKeyHarnesses(gemini), ['claude_code', 'codex'])
  assert.deepEqual(liteLlmByokRoute(gemini, 'claude_code'), { provider: 'gemini', apiBase: 'https://gemini.example.com', chatCompletionsOnly: false })
  assert.deepEqual(liteLlmByokRoute(gemini, 'codex'), { provider: 'gemini', apiBase: 'https://gemini.example.com', chatCompletionsOnly: false })
})

test('customHeadersSchema strictly validates names, values, blocked headers, count and byte limits', () => {
  const valid = customHeadersSchema.parse({ 'X-Title': 'Mikka', 'CF-Access-Client-Id': 'abc-123' })
  assert.deepEqual(valid, { 'X-Title': 'Mikka', 'CF-Access-Client-Id': 'abc-123' })

  const blocked = [
    'Host', 'content-length', 'Transfer-Encoding', 'Connection', 'Cookie',
    'Authorization', 'X-API-Key', 'x-goog-api-key', 'X-LiteLLM-Api-Key',
    'X-Forwarded-For', 'Origin', 'Referer', 'Keep-Alive', 'Upgrade',
  ]
  for (const name of blocked) {
    assert.equal(customHeadersSchema.safeParse({ [name]: 'val' }).success, false, `must block ${name}`)
  }

  // Case-insensitive duplicates
  assert.equal(customHeadersSchema.safeParse({ 'X-Tenant': 'a', 'x-tenant': 'b' }).success, false)
  // Invalid name characters & CRLF injection in value
  assert.equal(customHeadersSchema.safeParse({ 'Bad Header': 'val' }).success, false)
  assert.equal(customHeadersSchema.safeParse({ 'X-Test': 'ok\r\nInjected: yes' }).success, false)
  assert.equal(customHeadersSchema.safeParse({ 'X-Test': 'ok\nInjected: yes' }).success, false)
  // Size & count limits
  const tooMany = Object.fromEntries(Array.from({ length: MAX_CUSTOM_HEADERS + 1 }, (_, i) => [`X-H-${i}`, '1']))
  assert.equal(customHeadersSchema.safeParse(tooMany).success, false)
  assert.equal(customHeadersSchema.safeParse({ ['X-' + 'a'.repeat(MAX_CUSTOM_HEADER_NAME_BYTES)]: '1' }).success, false)
  assert.equal(customHeadersSchema.safeParse({ 'X-Big': 'a'.repeat(MAX_CUSTOM_HEADER_VALUE_BYTES + 1) }).success, false)

  // parseCustomHeaders strips blocked/invalid entries defensively
  assert.deepEqual(parseCustomHeaders({ Authorization: 'Bearer evil', 'X-Title': 'Good', 'X-Bad': 'a\r\nb' }), { 'X-Title': 'Good' })
  assert.equal(parseCustomHeaders({ Host: 'evil.example' }), undefined)
})

test('verifyApiKey sends protocol-specific auth headers, parses models, and forwards safe customHeaders', async () => {
  const key = fakeSecret('verify')
  const seen: { url: string; headers: Record<string, string> }[] = []
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const headers = init?.headers as Record<string, string>
    seen.push({ url, headers })
    if (url.includes('/v1beta/models')) {
      return Response.json({ models: [{ name: 'models/gemini-2.5-pro' }, { name: 'models/gemini-2.5-flash' }, { name: 'models/gemini-2.5-pro' }] })
    }
    return Response.json({ data: [{ id: 'model-a' }, { id: 'model-b' }] })
  }) as typeof fetch

  const openaiRes = await verifyApiKey({ modelsUrl: 'https://oai.example.com/v1/models', auth: 'openai', customHeaders: { 'X-Tenant': 't1', authorization: 'Bearer override' } }, key, mockFetch)
  assert.deepEqual(openaiRes, { ok: true, models: ['model-a', 'model-b'] })
  assert.equal(seen[0].headers.authorization, `Bearer ${key}`)
  assert.equal(seen[0].headers['X-Tenant'], 't1')

  const respRes = await verifyApiKey({ modelsUrl: 'https://resp.example.com/v1/models', auth: 'openai_responses' }, key, mockFetch)
  assert.deepEqual(respRes, { ok: true, models: ['model-a', 'model-b'] })
  assert.equal(seen[1].headers.authorization, `Bearer ${key}`)

  const anthRes = await verifyApiKey({ modelsUrl: 'https://anth.example.com/v1/models', auth: 'anthropic', customHeaders: { 'X-Org': 'org1' } }, key, mockFetch)
  assert.deepEqual(anthRes, { ok: true, models: ['model-a', 'model-b'] })
  assert.equal(seen[2].headers['x-api-key'], key)
  assert.equal(seen[2].headers['anthropic-version'], '2023-06-01')
  assert.equal(seen[2].headers['X-Org'], 'org1')

  const gemRes = await verifyApiKey({ modelsUrl: 'https://gem.example.com/v1beta/models', auth: 'gemini', customHeaders: { 'X-Project': 'p1' } }, key, mockFetch)
  assert.deepEqual(gemRes, { ok: true, models: ['gemini-2.5-pro', 'gemini-2.5-flash'] })
  assert.equal(seen[3].headers['x-goog-api-key'], key)
  assert.equal(seen[3].headers['X-Project'], 'p1')
})

test('model-list discovery does not mistake a partial, malformed or cursor-selected page for a full catalogue', async () => {
  const key = fakeSecret('catalogue')
  const anthropic = {modelsUrl:'https://anth.example.com/v1/models?limit=100',auth:'anthropic' as const}
  const gemini = {modelsUrl:'https://gem.example.com/v1beta/models',auth:'gemini' as const}
  const list = {data:[{id:'fixture-model-a'}]}
  const googleList = {models:[{name:'models/fixture-model-a'}]}
  const cases = [
    {target:anthropic,body:{...list,has_more:false},complete:true},
    {target:anthropic,body:{...list,has_more:true,last_id:'opaque-continuation'},complete:undefined},
    {target:anthropic,body:list,complete:undefined},
    {target:anthropic,body:{...list,has_more:false},headers:{link:'<https://anth.example.com/v1/models?after_id=token>; rel="next"'},complete:undefined},
    {target:{...anthropic,modelsUrl:anthropic.modelsUrl+'&after_id=token'},body:{...list,has_more:false},complete:undefined},
    {target:anthropic,body:{data:[...list.data,{id:42}],has_more:false},complete:undefined},
    {target:anthropic,body:{data:Array.from({length:205},(_,index)=>({id:'fixture-'+index})),has_more:false},complete:undefined},
    {target:gemini,body:{...googleList,nextPageToken:'opaque-continuation'},complete:undefined},
    {target:gemini,body:{...googleList,nextPageToken:''},complete:true},
    {target:gemini,body:googleList,complete:undefined},
  ] as const
  for (const {target,body,complete,...extra} of cases) {
    let requests = 0
    const result = await verifyApiKey(target,key,async () => {
      requests++
      return Response.json(body,{headers:'headers' in extra ? extra.headers : undefined})
    })
    assert.equal(result.ok,true)
    assert.equal(result.ok && result.catalogueComplete,complete)
    assert.equal(requests,1,'existing discovery does not follow provider continuations')
  }
})

test('detectApiKeyProtocol enforces SSRF checks and rejects invalid customHeaders before any fetch', async () => {
  const key = fakeSecret('ssrf')
  let calls = 0
  const noFetch = (async () => { calls++; return new Response('', { status: 500 }) }) as typeof fetch

  await assert.rejects(detectApiKeyProtocol('http://public.example.com/v1', key, { env: {}, fetch: noFetch, resolve: publicResolve }), { code: 'apiKeyBaseUrlInvalid' })
  await assert.rejects(detectApiKeyProtocol('https://127.0.0.1/v1', key, { env: {}, fetch: noFetch, resolve: publicResolve }), { code: 'apiKeyBaseUrlInvalid' })
  await assert.rejects(detectApiKeyProtocol('https://169.254.169.254/latest', key, { env: {}, fetch: noFetch, resolve: publicResolve }), { code: 'apiKeyBaseUrlInvalid' })
  await assert.rejects(detectApiKeyProtocol('https://private.example.com/v1', key, { env: {}, fetch: noFetch, resolve: async () => ['10.0.0.5'] }), { code: 'apiKeyBaseUrlInvalid' })
  await assert.rejects(detectApiKeyProtocol('https://user:pass@public.example.com/v1', key, { env: {}, fetch: noFetch, resolve: publicResolve }), { code: 'apiKeyBaseUrlInvalid' })
  await assert.rejects(detectApiKeyProtocol('https://public.example.com/v1', key, { env: {}, fetch: noFetch, resolve: publicResolve, customHeaders: { Cookie: 'session=abc' } }), { code: 'validationGeneric' })
  assert.equal(calls, 0)
})

test('detectApiKeyProtocol probes endpoints in parallel, detects each protocol, and never leaks the API key', async () => {
  const key = fakeSecret('detect-key')
  const headerVal = fakeSecret('hdr-val')

  // OpenAI detection
  const openaiDetected = await detectApiKeyProtocol('https://oai.example.com/v1', key, {
    env: {},
    resolve: publicResolve,
    customHeaders: { 'X-Client-Tag': headerVal },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = init?.headers as Record<string, string>
      assert.equal(headers['X-Client-Tag'], headerVal)
      if (url === 'https://oai.example.com/v1/models' && headers.authorization === `Bearer ${key}`) {
        return Response.json({ data: [{ id: 'gpt-4.1' }, { id: 'o4-mini' }] })
      }
      return new Response('', { status: 404 })
    }) as typeof fetch,
  })
  assert.deepEqual(openaiDetected, { protocol: 'openai', models: ['gpt-4.1', 'o4-mini'] })
  assert.equal(JSON.stringify(openaiDetected).includes(key), false)
  assert.equal(JSON.stringify(openaiDetected).includes(headerVal), false)

  // Anthropic detection
  const anthropicDetected = await detectApiKeyProtocol('https://anth.example.com', key, {
    env: {},
    resolve: publicResolve,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = init?.headers as Record<string, string>
      if (url === 'https://anth.example.com/v1/models' && headers['x-api-key'] === key && headers['anthropic-version'] === '2023-06-01') {
        return Response.json({ data: [{ id: 'claude-sonnet-4-5' }] })
      }
      return new Response('', { status: 404 })
    }) as typeof fetch,
  })
  assert.deepEqual(anthropicDetected, { protocol: 'anthropic', models: ['claude-sonnet-4-5'] })

  // Gemini detection
  const geminiDetected = await detectApiKeyProtocol('https://gem.example.com', key, {
    env: {},
    resolve: publicResolve,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = init?.headers as Record<string, string>
      if (url === 'https://gem.example.com/v1beta/models' && headers['x-goog-api-key'] === key) {
        return Response.json({ models: [{ name: 'models/gemini-2.5-pro' }] })
      }
      return new Response('', { status: 404 })
    }) as typeof fetch,
  })
  assert.deepEqual(geminiDetected, { protocol: 'gemini', models: ['gemini-2.5-pro'] })

  // Invalid key (401) throws apiKeyInvalid without leaking key
  try {
    await detectApiKeyProtocol('https://fail.example.com/v1', key, {
      env: {},
      resolve: publicResolve,
      fetch: (async () => new Response('unauthorized', { status: 401 })) as typeof fetch,
    })
    assert.fail('expected apiKeyInvalid')
  } catch (error) {
    assert.equal((error as { code?: string }).code, 'apiKeyInvalid')
    assert.equal(String(error).includes(key), false)
  }

  // Unavailable (all 404/500) throws apiKeyUnverifiable without leaking key
  await assert.rejects(
    detectApiKeyProtocol('https://down.example.com/v1', key, {
      env: {},
      resolve: publicResolve,
      fetch: (async () => new Response('', { status: 503 })) as typeof fetch,
    }),
    { code: 'apiKeyUnverifiable' },
  )
})

test('upstreamRequest forwards validated customHeaders as extra_headers and supports gemini & openai_responses', () => {
  const clientHeaders = new Headers({ 'anthropic-version': '2023-06-01' })
  const upstream = { url: 'http://litellm:4000', masterKey: 'internal' }

  const gemReq = upstreamRequest({
    protocol: 'anthropic',
    operation: 'messages',
    model: 'gemini-2.5-pro',
    body: { messages: [] },
    clientHeaders,
    upstream: {
      ...upstream,
      credential: {
        key: 'gem-key',
        provider: 'gemini',
        apiBase: 'https://gemini.example.com/',
        customHeaders: { 'X-Tenant': 'acme', Authorization: 'Bearer blocked' },
      },
    },
  })
  assert.equal(gemReq.body.model, 'gemini/gemini-2.5-pro')
  assert.equal(gemReq.body.custom_llm_provider, 'gemini')
  assert.deepEqual(gemReq.body.extra_headers, { 'X-Tenant': 'acme' })

  const respReq = upstreamRequest({
    protocol: 'openai',
    operation: 'responses',
    model: 'gpt-5',
    body: { input: 'hello' },
    clientHeaders,
    upstream: {
      ...upstream,
      credential: {
        key: 'oai-key',
        provider: 'openai',
        apiBase: 'https://resp.example.com/v1',
        chatCompletionsOnly: false,
        customHeaders: { 'X-Trace-Org': 'org-1' },
      },
    },
  })
  assert.equal(respReq.body.model, 'openai/gpt-5')
  assert.deepEqual(respReq.body.extra_headers, { 'X-Trace-Org': 'org-1' })
})

test('desktopActionSchemas validates detectProtocol, 4 protocols, and customHeaders', () => {
  const key = fakeSecret('rpc')
  assert.equal(desktopActionSchemas['model-api-keys.detectProtocol'].safeParse([{ baseUrl: 'https://api.example.com/v1', apiKey: key }]).success, true)
  assert.equal(desktopActionSchemas['model-api-keys.detectProtocol'].safeParse([{ baseUrl: 'https://api.example.com/v1', apiKey: key, customHeaders: { 'X-Title': 'Mikka' } }]).success, true)
  assert.equal(desktopActionSchemas['model-api-keys.detectProtocol'].safeParse([{ baseUrl: 'https://api.example.com/v1', apiKey: key, customHeaders: { Authorization: 'Bearer nope' } }]).success, false)

  for (const protocol of API_KEY_PROTOCOLS) {
    assert.equal(
      desktopActionSchemas['model-api-keys.createApiKey'].safeParse([{
        provider: 'custom',
        name: 'My Proxy',
        baseUrl: 'https://proxy.example.com/v1',
        protocol,
        apiKey: key,
        customHeaders: { 'X-App': 'Mikka' },
      }]).success,
      true,
      `createApiKey must accept ${protocol}`,
    )
  }
  assert.equal(
    desktopActionSchemas['model-api-keys.createApiKey'].safeParse([{
      provider: 'custom',
      name: 'My Proxy',
      baseUrl: 'https://proxy.example.com/v1',
      protocol: 'unknown_proto',
      apiKey: key,
    }]).success,
    false,
  )
})

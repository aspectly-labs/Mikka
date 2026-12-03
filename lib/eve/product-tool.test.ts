import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test, { mock } from 'node:test'
import type { ApprovalConfiguration } from 'eve/tools/approval'
import { createProductTool } from './product-tool'
import { productRpc, validateEveChatAttachments, type ProductCatalogueEntry, type ProductOperation } from './product-rpc'
import { internalEveScope } from './auth'
import { scopeAuth, type EveScope } from './scope'

const scope = {ownerId:'owner',botId:'10000000-0000-4000-8000-000000000001',workspaceId:'10000000-0000-4000-8000-000000000002',surface:'web' as const}
const binding = {sessionId:'wrun_fixture',turnId:'turn_0',executionId:'10000000-0000-4000-8000-000000000003'}
const input = {recipient:'fixture@example.invalid',body:'Proposed message'}
const definition: ProductCatalogueEntry = {name:'send_email',description:'Send mail',inputSchema:{type:'object'}}

test('the product tool reviews the exact durable call/input binding and never pauses for a person',async()=>{
  for(const status of ['not-applicable','denied','user-approval']) {
    const requests:ProductOperation[]=[]
    const rpc:typeof productRpc = async <T>(_scope:EveScope,request:ProductOperation)=>{assert.deepEqual(_scope,scope);requests.push(request);return {status} as T}
    const tool=createProductTool(scope,binding,definition,rpc)
    const approval=tool.approval as ApprovalConfiguration<unknown>
    assert.equal(approval.response,undefined,'there is no human response to authorize')
    const context={session:{id:binding.sessionId,turn:{id:binding.turnId},auth:{current:scopeAuth(scope)}},callId:'call_1',toolInput:input,abortSignal:new AbortController().signal}
    // Anything but a clear not-applicable stops the call; nothing becomes a prompt.
    assert.equal(await approval.request(context as never),status==='not-applicable'?'not-applicable':'denied')
    assert.deepEqual(requests,[{...binding,operation:'approval',name:definition.name,input,callId:'call_1'}])
    assert.equal(await approval.request({...context,session:{...context.session,id:'wrun_other'}} as never),'denied')
    assert.equal(await approval.request({...context,session:{...context.session,auth:{current:scopeAuth({...scope,ownerId:'other'})}}} as never),'denied')
    assert.equal(requests.length,1)
  }
})

test('execution sends no responder and copies no token capability',async()=>{
  const requests:ProductOperation[]=[]
  const rpc:typeof productRpc = async <T>(_scope:EveScope,request:ProductOperation)=>{requests.push(request);return {output:'sent'} as T}
  const tool=createProductTool(scope,binding,definition,rpc)
  const owner=scopeAuth(scope)
  const responder={...owner,getToken:()=>{throw new Error('must not access token')}}
  assert.equal(await tool.execute!(input as never,{callId:'call_1',abortSignal:new AbortController().signal,approval:{responder}} as never),'sent')
  assert.deepEqual(requests,[{...binding,operation:'execute',name:definition.name,input,callId:'call_1'}])
})

test('Web Search sends the server-selected model on the original execution and call despite model-supplied arguments', async () => {
  const frozen = { type: 'api_key' as const, keyId: '10000000-0000-4000-8000-000000000004', ownerId: scope.ownerId,
    consumerId: scope.botId, workspaceId: scope.workspaceId, modelId: 'fixture/original-model' }
  const requests: ProductOperation[] = []
  const rpc: typeof productRpc = async <T>(_scope: EveScope, request: ProductOperation) => {
    requests.push(request)
    return { output: 'example result' } as T
  }
  const tool = createProductTool(scope, { ...binding, runtime: { harness: 'ai_sdk', model: frozen.modelId, modelSelection: frozen } },
    { ...definition, name: 'web_search' }, rpc)
  const misleadingInput = { query: 'fixture', webSearchModel: { modelId: 'model-chosen' } }
  const context = { callId: 'stable-call', abortSignal: new AbortController().signal }
  await tool.execute!(misleadingInput as never, context as never)
  await tool.execute!(misleadingInput as never, context as never)
  const managed = createProductTool(scope, { ...binding, runtime: { harness: 'ai_sdk', model: 'fixture/managed' } },
    { ...definition, name: 'web_search' }, rpc)
  await managed.execute!(misleadingInput as never, context as never)
  assert.deepEqual(requests, [frozen, frozen, null].map(webSearchModel => ({ ...binding, operation: 'execute', name: 'web_search', input: misleadingInput,
    callId: context.callId, webSearchModel })))
})

test('attachment validation uses the scoped versioned request and preserves rejection codes', async t => {
  t.mock.property(process, 'env', {
    ...process.env,
    MIKKA_EDITION: 'community',
    MIKKA_EVE_HOST: 'local',
    MIKKA_APP_ORIGIN: 'https://mikka-installation.example.invalid',
    BETTER_AUTH_URL: 'https://login.example.invalid',
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  })
  const fileId = '10000000-0000-4000-8000-000000000004'
  const signal = new AbortController().signal
  const fetch = t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(options.signal, signal)
    const request = new Request(url, options)
    assert.equal(internalEveScope(request.headers.get('authorization'))?.botId, scope.botId)
    assert.deepEqual(await request.json(), {
      operation: 'validateChatAttachments', version: 1, sessionId: binding.sessionId, fileIds: [fileId],
    })
    return Response.json({ status: 'rejected', code: 'notFound' })
  })
  await assert.rejects(validateEveChatAttachments(scope, undefined, [fileId], signal), { message: 'attachmentChatRequired' })
  await assert.rejects(validateEveChatAttachments(scope, binding.sessionId, ['10000000-0000-4000-0000-000000000004'], signal), { message: 'notFound' })
  assert.equal(fetch.mock.callCount(), 0)
  await assert.rejects(validateEveChatAttachments(scope, binding.sessionId, [fileId], signal), { message: 'notFound' })
  assert.equal(fetch.mock.callCount(), 1)
})

test('self-hosted product RPC uses the configured server and reserves the private capability for Cloudflare', async t => {
  t.mock.property(process, 'env', {
    ...process.env,
    MIKKA_EDITION: 'community',
    MIKKA_EVE_HOST: 'local',
    MIKKA_APP_ORIGIN: 'https://mikka-installation.example.invalid',
    BETTER_AUTH_URL: 'https://login.example.invalid',
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    MIKKA_EVE_PRODUCT_TOKEN: randomBytes(32).toString('hex'),
  })
  const calls: Request[] = []
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    calls.push(new Request(url, options))
    return Response.json({ accepted: true })
  })
  const operation: ProductOperation = { ...binding, operation: 'finish', outcome: 'completed' }
  assert.deepEqual(await productRpc(scope, operation), { accepted: true })
  assert.equal(calls.length, 1)
  const [request] = calls
  assert.equal(request.method, 'POST')
  assert.equal(request.url, 'https://mikka-installation.example.invalid/mikka/api/internal/eve/tools')
  assert.equal(request.redirect, 'error')
  assert.deepEqual(internalEveScope(request.headers.get('authorization')), scope)
  assert.equal(request.headers.has('x-mikka-product-capability'), false)
  assert.deepEqual(await request.json(), operation)

  process.env.MIKKA_EVE_HOST = 'cloudflare'
  delete process.env.MIKKA_EVE_PRODUCT_TOKEN
  await assert.rejects(productRpc(scope, operation), { message: 'agentToolUnavailable' })
  assert.equal(calls.length, 1)
})


test('Cloudflare product RPC carries the native Eve scope without a second signed expiring credential', async t => {
  t.mock.property(process, 'env', { ...process.env, MIKKA_EVE_HOST: 'cloudflare', MIKKA_EVE_PRODUCT_TOKEN: 'private-runtime-capability', BETTER_AUTH_SECRET: '' })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    calls++
    const request = new Request(url, options)
    assert.equal(request.url, 'https://product.internal/mikka/api/internal/eve/tools')
    assert.equal(request.headers.get('authorization'), null)
    assert.deepEqual(JSON.parse(request.headers.get('x-mikka-eve-scope')!), scope)
    assert.equal(request.headers.get('x-mikka-product-capability'), 'private-runtime-capability')
    return Response.json({ accepted: true })
  })
  assert.deepEqual(await productRpc(scope, { ...binding, operation: 'finish', outcome: 'completed' }), { accepted: true })
  assert.equal(calls, 1)
})


test('actual review and execution bind the existing app contract only when invoked', async () => {
  const pendingBinding = { sessionId: binding.sessionId, turnId: binding.turnId }
  const allocations: unknown[] = []
  const requests: ProductOperation[] = []
  let closed = false
  mock.module(new URL('./product-definitions.ts', import.meta.url).href, { namedExports: {
    async beginProductAction(actual: EveScope, current: typeof pendingBinding) {
      assert.deepEqual(actual, scope)
      assert.deepEqual(current, pendingBinding)
      allocations.push(current)
      if (closed) throw new Error('agentExecutionClosed')
      return binding.executionId
    },
  } })
  const rpc: typeof productRpc = async <T>(_scope: EveScope, request: ProductOperation) => {
    // The deployed app requires this ID and rechecks its running execution key.
    assert.notEqual(request.operation, 'validateChatAttachments')
    assert.equal('executionId' in request ? request.executionId : undefined, binding.executionId)
    requests.push(request)
    return (request.operation === 'approval' ? { status: 'not-applicable' } : { output: 'sent' }) as T
  }
  const tool = createProductTool(scope, pendingBinding, definition, rpc)
  const readTool = createProductTool(scope, pendingBinding, { ...definition, needsApprovalReview: false }, rpc)
  const context = { session: { id: binding.sessionId, turn: { id: binding.turnId }, auth: { current: scopeAuth(scope) } },
    callId: 'call_lazy', toolInput: input, abortSignal: new AbortController().signal }
  assert.equal(allocations.length, 0)
  assert.equal(await (readTool.approval as ApprovalConfiguration<unknown>).request(context as never), 'not-applicable')
  assert.equal(allocations.length, 0)
  assert.equal(await readTool.execute!(input as never, context as never), 'sent')
  assert.equal(await (tool.approval as ApprovalConfiguration<unknown>).request(context as never), 'not-applicable')
  // Eve may reconstruct the tool between review and execution. Allocation uses the same business key.
  const resumed = createProductTool(scope, pendingBinding, definition, rpc)
  assert.equal(await resumed.execute!(input as never, context as never), 'sent')
  assert.equal(allocations.length, 3)
  assert.deepEqual(requests.map(request => request.operation), ['execute', 'approval', 'execute'])
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(async () => resumed.execute!(input as never, { ...context, abortSignal: aborted.signal } as never), { name: 'AbortError' })
  assert.equal(allocations.length, 3)
  closed = true
  await assert.rejects(async () => resumed.execute!(input as never, context as never), /agentExecutionClosed/)
  assert.equal(requests.length, 3)
})

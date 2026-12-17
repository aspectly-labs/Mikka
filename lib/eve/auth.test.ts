import assert from 'node:assert/strict'
import test from 'node:test'
import {signInternalEveAuthorization} from './host-authorization.mjs'
import {ActionFailureError} from '../action-error'
import {WorkspaceError} from '../workspace-error'
import {internalEveAuthorization,internalEveScope,internalEveHeaders,internalEveRequestScope,isRevokedEveScopeError} from './auth'
import {conversationAddress,scopeAuth,scopeFromAuth} from './scope'

test('host eve credentials bind exact owner, Bot, Workspace and surface with expiry',()=>{
  const prior=process.env.BETTER_AUTH_SECRET
  process.env.BETTER_AUTH_SECRET='fixture-host-key-with-more-than-thirty-two-characters'
  try {
    const scope={ownerId:'alice',botId:'11111111-1111-4111-8111-111111111111',workspaceId:'22222222-2222-4222-8222-222222222222',surface:'web' as const}
    const header=internalEveAuthorization(scope,1000)
    assert.deepEqual(internalEveScope(header,1001),scope)
    assert.equal(internalEveScope(header,61000),null)
    assert.equal(internalEveScope(header.replace('mev_','mev_x'),1001),null)
    assert.equal(internalEveScope(header+'x',1001),null)
    assert.deepEqual(scopeFromAuth(scopeAuth(scope)),scope)
    assert.notEqual(conversationAddress(scope),conversationAddress({...scope,ownerId:'bob'}))
    assert.notEqual(conversationAddress(scope),conversationAddress({...scope,surface:'slack'}))
    assert.throws(()=>scopeFromAuth({...scopeAuth(scope),authenticator:'unknown'}),/authRequired/)
  } finally {if(prior===undefined)delete process.env.BETTER_AUTH_SECRET;else process.env.BETTER_AUTH_SECRET=prior}
})


test('Cloudflare accepts only binding provenance and rejects legacy bearer, cookies and caller scope', t => {
  t.mock.property(process, 'env', { ...process.env, MIKKA_API_INGRESS: 'cloudflare', BETTER_AUTH_SECRET: 'fixture-host-key-with-more-than-thirty-two-characters' })
  const scope = {ownerId:'owner',botId:'11111111-1111-4111-8111-111111111111',workspaceId:'22222222-2222-4222-8222-222222222222',surface:'web' as const}
  const headers = internalEveHeaders(scope)
  assert.equal(headers.authorization, undefined)
  const request = (headers: Record<string,string>) => new Request('https://app.example/mikka/api/internal/eve/tools', {headers})
  for (const denied of [{}, headers, {authorization:internalEveAuthorization(scope)}, {'x-mikka-eve-binding-scope':'{bad'}, {'x-mikka-eve-binding-scope':'null'}, {cookie:'better-auth.session_token=fixture'}]) {
    assert.equal(internalEveRequestScope(request(denied)), null)
  }
  assert.deepEqual(internalEveRequestScope(request({'x-mikka-eve-binding-scope':JSON.stringify(scope)})), scope)
})

test('self-hosted Eve tolerates a small clock offset while keeping the strict expiry window', t => {
  t.mock.property(process, 'env', { ...process.env, BETTER_AUTH_SECRET: 'synthetic-self-hosted-clock-fixture-key' })
  const scope = { ownerId: 'owner', botId: '11111111-1111-4111-8111-111111111111', workspaceId: '22222222-2222-4222-8222-222222222222', surface: 'web' as const }
  const issuedAt = 100_000
  const header = internalEveAuthorization(scope, issuedAt)
  for (const offset of [-1_000, -1, 0, 29_000, 58_999]) {
    assert.deepEqual(internalEveScope(header, issuedAt + offset), scope, `verifier offset ${offset}ms`)
  }
  for (const offset of [-1_001, -2_000, 59_000, 59_001]) {
    assert.equal(internalEveScope(header, issuedAt + offset), null, `verifier offset ${offset}ms`)
  }
})

test('an isolated operator can issue the same Eve credential with its explicit host key', t => {
  const hostSecret = 'synthetic-eve-operator-fixture-key'
  const scope = { ownerId: 'operator', botId: '11111111-1111-4111-8111-111111111111', workspaceId: '22222222-2222-4222-8222-222222222222', surface: 'web' as const }
  const issuedAt = 100_000
  t.mock.property(process, 'env', { ...process.env, BETTER_AUTH_SECRET: 'different-environment-fixture-key' })
  const header = signInternalEveAuthorization(scope, hostSecret, issuedAt)
  assert.equal(internalEveScope(header, issuedAt), null)
  assert.throws(() => signInternalEveAuthorization(scope, '', issuedAt), /authRequired/)
  process.env.BETTER_AUTH_SECRET = hostSecret
  assert.equal(header, internalEveAuthorization(scope, issuedAt))
  assert.deepEqual(internalEveScope(header, issuedAt - 1), scope)
})

test('isRevokedEveScopeError matches only known scope denials and preserves infrastructure failures', () => {
  assert.equal(isRevokedEveScopeError(new ActionFailureError('workspaceAccessDenied')), true)
  assert.equal(isRevokedEveScopeError(new WorkspaceError('workspaceAccessDenied')), true)
  assert.equal(isRevokedEveScopeError(new Error('botNotFound')), true)
  assert.equal(isRevokedEveScopeError(new ActionFailureError('validationGeneric')), false)
  assert.equal(isRevokedEveScopeError(new WorkspaceError('workspaceNotFound')), false)
  assert.equal(isRevokedEveScopeError(new Error('workspaceAccessDenied')), false)
  assert.equal(isRevokedEveScopeError(Object.assign(new Error('relation "bots" does not exist'), { code: '42P01' })), false)
  assert.equal(isRevokedEveScopeError(null), false)
  assert.equal(isRevokedEveScopeError('botNotFound'), false)
})

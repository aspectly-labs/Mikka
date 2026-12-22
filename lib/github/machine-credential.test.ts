import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'

const repo = 'v2/github.com/fixture/project'
const config = { id:'57',pem:'synthetic-app-signing-input' }
let linkedBroker = false
let configAvailable = true
const stub = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(path,import.meta.url).href,{ namedExports })
const broadCredential = mock.fn(async () => ({ token:'fixture-ordinary',expiresAt:null }))
const readAuthority = mock.fn(async (userId: string, remoteKey: string) => {
  assert.equal(userId,'fixture-user')
  assert.equal(remoteKey,repo)
  return { repository:{ id:'412',installationId:'56' },kind:'user' }
})
stub('./cloud.ts',{ useCloudGitHub:async () => linkedBroker,cloudGitHubCredential:async () => null })
stub('./app-config.ts',{ readGitHubAppConfig:async () => configAvailable ? config : {} })
stub('./repository-installation.ts',{ linkedGitHubAccountId:async () => '123' })
stub('./user-access.ts',{ githubTokenForUser:broadCredential,githubRepositoryReadCredential:readAuthority })
stub('../suggestions/github-redelivery.ts',{ githubAppJwt:(id: string) => { assert.equal(id,config.id);return 'fixture-app-assertion' } })
let credential: typeof import('./machine-credential')['githubMachineCredential']
before(async () => { ({ githubMachineCredential:credential } = await import('./machine-credential')) })
beforeEach(() => { linkedBroker=false;configAvailable=true; broadCredential.mock.resetCalls();readAuthority.mock.resetCalls() })

const response = () => ({ token:'fixture-restricted',expires_at:new Date(Date.now()+60*60_000).toISOString(),
  permissions:{ contents:'read',pull_requests:'read',metadata:'read' },repositories:[{ id:412 }] })

test('a read-only worker can receive only GitHub-confirmed read access to its exact repository', async t => {
  const provider = t.mock.method(globalThis,'fetch',async (url: string, init: RequestInit) => {
    assert.equal(url,'https://api.github.com/app/installations/56/access_tokens')
    assert.equal(init.method,'POST')
    assert.equal(init.redirect,'error')
    assert.deepEqual(JSON.parse(String(init.body)),{ repository_ids:[412],permissions:{ contents:'read',pull_requests:'read' } })
    return Response.json(response(),{ status:201 })
  })
  const grant = await credential('fixture-user',{ remoteKey:repo,readOnly:true })
  assert.equal(grant.token,'fixture-restricted')
  assert.equal(grant.installationId,'56')
  assert.equal(provider.mock.callCount(),1)
  assert.equal(readAuthority.mock.callCount(),1)
  assert.equal(broadCredential.mock.callCount(),0)
})

test('unverified scope or a missing restricted issuer never falls back to the ordinary grant', async t => {
  let result: unknown
  const provider = t.mock.method(globalThis,'fetch',async () => Response.json(result,{ status:201 }))
  for (const refusal of [
    { ...response(),permissions:{ contents:'write' } },
    { ...response(),repositories:[{ id:101 }] },
    { ...response(),repositories:undefined },
    { ...response(),permissions:undefined },
  ]) {
    result=refusal
    await assert.rejects(credential('fixture-user',{ remoteKey:repo,readOnly:true }),{ code:'githubUnavailable' })
  }
  linkedBroker=true
  await assert.rejects(credential('fixture-user',{ remoteKey:repo,readOnly:true }),{ code:'githubNotConfigured' })
  linkedBroker=false; configAvailable=false
  await assert.rejects(credential('fixture-user',{ remoteKey:repo,readOnly:true }),{ code:'githubNotConfigured' })
  assert.equal(provider.mock.callCount(),4)
  assert.equal(broadCredential.mock.callCount(),0)
  assert.equal((await credential('fixture-user',{ remoteKey:repo })).token,'fixture-ordinary')
})

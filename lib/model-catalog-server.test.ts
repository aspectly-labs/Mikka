import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import type { Pool } from 'pg'
import { cachedGatewayCatalogueOffers, modelCatalog, observeCachedGatewayCatalogueOffer, resetModelCatalogForTests } from './model-catalog-server'
import { CATALOG_SNAPSHOT } from './model-catalog'
import { creditsModels, observeReviewCreditsOffer } from './credits-models'
import { SELF_HOSTED_DEFAULT_CATALOG_ID } from './model-gateway/config'
import { providerModelCatalogue, reviewCreditsAuthority } from './model-review-authority'

const live = { data: [
  { id: 'acme/tool-model', owned_by: 'acme', name: 'Tool Model', type: 'language', tags: ['tool-use'], pricing: { input: '0.000001', output: '0.000002' } },
  { id: 'anthropic/claude-opus-5.5', owned_by: 'anthropic', name: 'Claude Opus 5.5', type: 'language', tags: ['tool-use'], pricing: { input: '0.000005', output: '0.000025' } },
  { id: 'openai/gpt-image-2', owned_by: 'openai', type: 'image', tags: [] },
] }
let reads = 0
const answer = (body: unknown, status = 200) => (async (url: string | URL | Request, init?: RequestInit) => {
  reads++
  assert.equal(String(url), 'https://litellm.example/v1/mikka/catalog')
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-master-key')
  return Response.json(body, { status })
}) as typeof fetch

const originals = { MIKKA_LITELLM_URL: process.env.MIKKA_LITELLM_URL, MIKKA_LITELLM_MASTER_KEY: process.env.MIKKA_LITELLM_MASTER_KEY }
beforeEach(() => {
  resetModelCatalogForTests()
  reads = 0
  process.env.MIKKA_LITELLM_URL = 'https://litellm.example'
  process.env.MIKKA_LITELLM_MASTER_KEY = 'fixture-master-key'
})
afterEach(() => {
  for (const [key, value] of Object.entries(originals)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test('the live list is read once a day, chat models only, featured ones first', async () => {
  const first = await modelCatalog(answer(live), 0)
  assert.deepEqual(first.map(model => model.id), ['anthropic/claude-opus-5.5', 'acme/tool-model'])
  assert.equal(await modelCatalog(answer(live), 23 * 60 * 60 * 1000), first)
  assert.equal(reads, 1)
  await modelCatalog(answer(live), 25 * 60 * 60 * 1000)
  assert.equal(reads, 2)
})

test('an unreachable Gateway answers with the shipped snapshot and is tried again ten minutes later', async () => {
  assert.deepEqual(await modelCatalog(answer({ error: 'down' }, 503), 0), [...CATALOG_SNAPSHOT])
  await modelCatalog(answer(live), 5 * 60 * 1000)
  assert.equal(reads, 1)
  const recovered = await modelCatalog(answer(live), 11 * 60 * 1000)
  assert.equal(reads, 2)
  assert.equal(recovered.length, 2)
})

test('only a fresh successful Gateway snapshot with a priced entry proves a credits offer', async () => {
  const offered = 'acme/tool-model'
  const unpriced = {id:'acme/unpriced-tool',type:'language',tags:['tool-use']}
  assert.equal(cachedGatewayCatalogueOffers(offered,0),false)
  await modelCatalog(answer({data:[...live.data,unpriced]}),0)
  assert.equal(cachedGatewayCatalogueOffers(offered,0),true)
  assert.equal(cachedGatewayCatalogueOffers(unpriced.id,0),false)
  assert.equal(cachedGatewayCatalogueOffers('acme/retired-tool-model',0),false)
  const expiredAt = 25*60*60*1000
  assert.equal(cachedGatewayCatalogueOffers(offered,expiredAt),false)
  await modelCatalog(answer({ error:'down' },503),expiredAt)
  assert.equal(cachedGatewayCatalogueOffers(offered,expiredAt),false)
  assert.equal(reads,2,'checking an offer must not refresh the Gateway')
})

test('the same priced observation must survive an awaited decision; replacement is not confirmation', async () => {
  const offered = 'acme/tool-model'
  const ttl = 24*60*60*1000
  await modelCatalog(answer(live),0)
  const initial = observeCachedGatewayCatalogueOffer(offered,ttl-1)
  assert.equal(initial?.(ttl-1),true)
  assert.equal(initial?.(ttl),false)
  assert.equal(reads,1,'checking expiry does not fetch')
  await modelCatalog(answer(live),ttl)
  assert.equal(cachedGatewayCatalogueOffers(offered,ttl),true,'the replacement is priced too')
  assert.equal(initial?.(ttl),false,'a new observation cannot retrospectively bracket the read')
  assert.equal(observeCachedGatewayCatalogueOffer(offered,ttl)?.(ttl),true)
})

test('hosted review can refresh on demand without granting spend from stale or fallback entries', async t => {
  const edition = process.env.MIKKA_EDITION
  process.env.MIKKA_EDITION = 'cloud'
  t.after(() => {
    if (edition === undefined) delete process.env.MIKKA_EDITION
    else process.env.MIKKA_EDITION = edition
  })
  let fail = false
  t.mock.method(globalThis,'fetch',async (url: string | URL | Request, init?: RequestInit) =>
    (fail ? answer({ error:'down' },503) : answer(live))(url,init))
  const name = 'acme/tool-model'
  assert.equal(await observeReviewCreditsOffer(name),undefined,'cache-only read on cold process does not fetch')
  const observed = await Promise.all([observeReviewCreditsOffer(name,true),observeReviewCreditsOffer(name,true)])
  assert.deepEqual(observed.map(confirm => confirm?.()),[true,true])
  assert.equal(reads,1,'cold consumers share one in-flight catalogue read')

  resetModelCatalogForTests()
  await modelCatalog(answer(live),Date.now()-25*60*60*1000)
  fail = true
  const beforeExpiry = reads
  assert.equal(await observeReviewCreditsOffer(name,true),undefined)
  assert.equal(await observeReviewCreditsOffer(name,true),undefined)
  assert.equal(reads,beforeExpiry+1,'failed refresh is bounded and its fallback is not an offer')

  const beforeCommunity = reads
  process.env.MIKKA_EDITION = 'community'
  resetModelCatalogForTests()
  assert.equal(await observeReviewCreditsOffer(name,true),undefined)
  assert.equal(reads,beforeCommunity,'self-hosted use does not gain a new hosted catalogue lookup')
})

test('a warmed Cloud list cannot authorize non-default Community review models', async t => {
  const edition = process.env.MIKKA_EDITION
  process.env.MIKKA_EDITION = 'cloud'
  t.after(() => {
    if (edition === undefined) delete process.env.MIKKA_EDITION
    else process.env.MIKKA_EDITION = edition
  })
  const name = 'acme/tool-model'
  await modelCatalog(answer(live))
  const hosted = await observeReviewCreditsOffer(name)
  assert.equal(hosted?.(),true)
  assert.equal(await observeReviewCreditsOffer(SELF_HOSTED_DEFAULT_CATALOG_ID),undefined)
  assert.ok((await creditsModels()).some(item => item.id === name))

  process.env.MIKKA_EDITION = 'community'
  assert.equal(hosted?.(),false,'the Cloud witness cannot be reused under another edition')
  assert.deepEqual((await creditsModels()).map(item => item.id),[SELF_HOSTED_DEFAULT_CATALOG_ID])
  assert.equal(await observeReviewCreditsOffer(name,true),undefined)
  const local = await observeReviewCreditsOffer(SELF_HOSTED_DEFAULT_CATALOG_ID)
  assert.equal(local?.(),true)
  delete process.env.MIKKA_LITELLM_URL
  assert.equal(local?.(),false)
  assert.equal(await observeReviewCreditsOffer(SELF_HOSTED_DEFAULT_CATALOG_ID),undefined)
  assert.equal(reads,1,'only the synthetic catalogue warm-up ran')
})

test('catalog read failures log only cause name and code, never raw error messages', async () => {
  const warnings: unknown[][] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  try {
    const secret = 'Bearer sk-synthetic-do-not-log'
    const failingFetch = (async () => { throw new TypeError(`upstream rejected ${secret}`) }) as typeof fetch
    assert.deepEqual(await modelCatalog(failingFetch, 0), [...CATALOG_SNAPSHOT])
    assert.equal(warnings.length, 1)
    const serialized = JSON.stringify(warnings[0])
    assert.equal(serialized.includes(secret), false)
    assert.deepEqual(warnings[0][1], { causes: [{ name: 'TypeError' }] })
  } finally {
    console.warn = originalWarn
  }
})

const scope = { ownerId:'fixture-owner',workspaceId:'174c4a87-2122-4d0c-b913-adc09e17f9dc' }
const model = { harness:'codex' as const,model:'anthropic/claude-sonnet-5.5' }
const key = { provider:'anthropic',protocol:'anthropic',baseUrl:null,responsesApi:false,models:['claude-sonnet-5-5'],modelsError:null }
const enabled = { keys:[],possibleSeat:false,hosted:true,setting:model.model,seatOffers:[] }
function statement<T>(snapshot: T) {
  let reads = 0
  const query = { async query(sql: string, args: unknown[]) {
    reads++
    assert.equal(reads,1,'no independent policy/candidate reads can cross snapshots')
    assert.deepEqual(args.slice(0,2),[scope.ownerId,scope.workspaceId])
    assert.match(sql,/workspace_personal_policies/)
    assert.match(sql,/model_api_keys/)
    assert.match(sql,/byos_connections/)
    return { rows:[snapshot] }
  } } as unknown as Pick<Pool,'query'>
  return { query, ran:() => assert.equal(reads,1) }
}

test('first review payer needs current settings and has no already known native route on either Agent', async () => {
  for (const [overrides,allowed] of [
    [{},true],
    [{hosted:false},false],
    [{hosted:null},false],
    [{setting:'anthropic/another-model'},false],
    [{possibleSeat:true},false],
    [{keys:[key]},false],
    [{seatOffers:[{provider:'claude',model:'claude-sonnet-5-5'}]},false],
    [{keys:[{ ...key,modelSettings:{models:{'claude-sonnet-5-5':{enabled:false}}} }]},true],
    [{keys:[{ ...key,models:['claude-haiku-5-5'] }]},true],
  ] as const) {
    const fixture = statement({ ...enabled,...overrides })
    assert.equal(await reviewCreditsAuthority(fixture.query,scope,model,false,model.model),allowed)
    fixture.ran()
  }
  const unknownOtherAgent = statement({ ...enabled,keys:[{ ...key,models:['claude-haiku-5-5'] }] })
  assert.equal(await reviewCreditsAuthority(unknownOtherAgent.query,scope,model,true,model.model),false,
    'when no Agent was named, a compatible unresolved native route is part of the cohort')
})

test('known missing and unknown catalogue evidence stay distinct', async () => {
  const model = {harness:'claude_code' as const,model:'anthropic/claude-sonnet-5.5'}
  const omitted = { ...key,models:['claude-haiku-5-5'],modelSettings:{ catalogueComplete:true } }
  assert.equal(await providerModelCatalogue(statement({ ...enabled,keys:[omitted] }).query,scope,model),'absent')
  const partialAlternate = { ...omitted,provider:'custom',modelSettings:null }
  assert.equal(await providerModelCatalogue(statement({ ...enabled,keys:[omitted,partialAlternate] }).query,scope,model),'unconfirmed')
  assert.equal(await providerModelCatalogue(statement(enabled).query,scope,model),'noSource')
})

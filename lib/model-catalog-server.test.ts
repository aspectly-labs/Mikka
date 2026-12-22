import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { cachedGatewayCatalogueOffers, modelCatalog, resetModelCatalogForTests } from './model-catalog-server'
import { CATALOG_SNAPSHOT } from './model-catalog'
import { creditsModelKnownOffered } from './credits-models'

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
  assert.deepEqual(await Promise.all([creditsModelKnownOffered(name,'owner'),creditsModelKnownOffered(name,'owner')]),[true,true])
  assert.equal(reads,1,'cold consumers share one in-flight catalogue read')

  resetModelCatalogForTests()
  await modelCatalog(answer(live),Date.now()-25*60*60*1000)
  fail = true
  const beforeExpiry = reads
  assert.equal(await creditsModelKnownOffered(name,'owner'),false)
  assert.equal(await creditsModelKnownOffered(name,'owner'),false)
  assert.equal(reads,beforeExpiry+1,'failed refresh is bounded and its fallback is not an offer')

  const beforeCommunity = reads
  process.env.MIKKA_EDITION = 'community'
  resetModelCatalogForTests()
  assert.equal(await creditsModelKnownOffered(name,'owner'),false)
  assert.equal(reads,beforeCommunity,'self-hosted use does not gain a new hosted catalogue lookup')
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

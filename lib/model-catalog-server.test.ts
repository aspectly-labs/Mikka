import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { modelCatalog } from './model-catalog-server'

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

test('concurrent readers share the Gateway response in its order and later calls see changes', async () => {
  const [first, second] = await Promise.all([modelCatalog(answer(live)), modelCatalog(answer(live))])
  assert.equal(reads, 1)
  assert.equal(first, second)
  assert.deepEqual(first.map(model => model.id), ['acme/tool-model', 'anthropic/claude-opus-5.5'])
  assert.deepEqual(await modelCatalog(answer({ data: [] })), [])
})

test('catalog read failures log only cause name and code, never raw error messages', async () => {
  const warnings: unknown[][] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  try {
    const secret = 'Bearer sk-synthetic-do-not-log'
    const failingFetch = (async () => { throw new TypeError(`upstream rejected ${secret}`) }) as typeof fetch
    await modelCatalog(answer(live))
    assert.deepEqual(await modelCatalog(failingFetch), [])
    assert.equal(warnings.length, 1)
    const serialized = JSON.stringify(warnings[0])
    assert.equal(serialized.includes(secret), false)
    assert.deepEqual(warnings[0][1], { causes: [{ name: 'TypeError' }] })
  } finally {
    console.warn = originalWarn
  }
})

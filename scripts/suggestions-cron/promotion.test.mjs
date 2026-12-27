import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readCronPromotion } from './promotion.mjs'

const sha = 'a'.repeat(40), different = 'b'.repeat(40)
const record = { product: sha, servedBuild: sha, apiBuild: sha, releasePin: 'aaaaaaaaaaaa-42-1', gatewayVersionSha256: 'c'.repeat(64) }
const options = { token: 'test', receipt: 'pipeline:42:1', authority: async () => ({ provider: 'cloudflare', sha }) }

test('a receipt must cover the exact live product, Web and API', async () => {
  const result = await readCronPromotion({ ...options, verify: async (pin, { token }) => {
    assert.equal(pin, 'pipeline:42:1')
    assert.equal(token, 'test')
    return record
  } })
  assert.deepEqual(result, { sha, id: record.releasePin, gatewayVersionSha256: record.gatewayVersionSha256 })
  for (const patch of [{ product: different }, { servedBuild: different }, { apiBuild: different }]) {
    await assert.rejects(readCronPromotion({ ...options, verify: async () => ({ ...record, ...patch }) }), /source_mismatch/)
  }
  await assert.rejects(readCronPromotion({ ...options, verify: async () => record, authority: async () => ({ provider: 'vercel', sha }) }), /origin_invalid/)
})

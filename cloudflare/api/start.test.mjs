import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { verifyBusinessWorld, verifyConfiguration, verifyImage } from './start.mjs'

const build = 'a'.repeat(40), overlay = 'b'.repeat(40), id = 'aaaaaaaaaaaa-1949-1'
const env = {
  NODE_ENV: 'production', MIKKA_EDITION: 'cloud', MIKKA_DEPLOYMENT_STAGE: 'production',
  BETTER_AUTH_URL: 'https://app.example', MIKKA_EVE_ORIGIN: 'https://eve.example',
  BETTER_AUTH_SECRET: 'test', DATABASE_URL: 'postgres://workspace',
  MIKKA_DATABASE_URL: 'postgres://mikka', WORKFLOW_TARGET_WORLD: '@test/durable-world',
}

test('the hosted API uses the exact official node-server build, overlay and deployment', () => {
  const args = { MIKKA_BUILD_REVISION: build, MIKKA_UI_OVERLAY_SHA: overlay, MIKKA_DEPLOYMENT_ID: id }
  const evidence = { preset: 'node-server', revision: build, overlaySha: overlay, deploymentId: id }
  verifyImage(evidence, args)
  for (const key of Object.keys(evidence)) assert.throws(() => verifyImage({ ...evidence, [key]: 'stale' }, args))
  for (const key of Object.keys(args)) assert.throws(() => verifyImage(evidence, { ...args, [key]: '' }))
})

test('the hosted API needs two trusted service origins, existing PostgreSQL configuration and an external workflow target', () => {
  verifyConfiguration(env)
  for (const key of Object.keys(env)) assert.throws(() => verifyConfiguration({ ...env, [key]: '' }))
  for (const value of [env.BETTER_AUTH_URL, 'https://eve.example/mikka/api/agents', 'http://eve.example', 'https://someone@eve.example', 'https://*.example']) {
    assert.throws(() => verifyConfiguration({ ...env, MIKKA_EVE_ORIGIN: value }), /ORIGINS_INVALID/)
  }
  for (const choice of ['local', 'vercel', '@workflow/world-local', '@workflow/world-vercel']) {
    assert.throws(() => verifyConfiguration({ ...env, WORKFLOW_TARGET_WORLD: choice }), /HOSTED_WORLD_REQUIRED/)
  }
  assert.throws(() => verifyConfiguration({ ...env, VERCEL_ENV: 'production' }), /EDITION_INVALID/)
  verifyConfiguration({ ...env, MIKKA_DEPLOYMENT_STAGE: 'preview' })
  for (const stage of [undefined, 'development', 'prod']) {
    assert.throws(() => verifyConfiguration({ ...env, MIKKA_DEPLOYMENT_STAGE: stage }), /DEPLOYMENT_STAGE_INVALID/)
  }
})

test('the hosted image verifies its bundled WDK business client and requires scoped private bindings', () => {
  const bytes = Buffer.from('qualification module')
  const evidence = { businessWorld: { path: 'world-business.mjs', sha256: createHash('sha256').update(bytes).digest('hex') } }
  verifyBusinessWorld(evidence, bytes)
  assert.throws(() => verifyBusinessWorld({}, bytes), /BUSINESS_WORLD_MISMATCH/)
  assert.throws(() => verifyBusinessWorld(evidence, Buffer.from('different')), /BUSINESS_WORLD_MISMATCH/)
  const bindings = { ...env, MIKKA_API_INGRESS: 'cloudflare', MIKKA_EVE_ORIGIN: 'https://eve.internal',
    MIKKA_DEPLOYMENT_ID: id, WORKFLOW_TARGET_WORLD: '/app/world-business.mjs',
    MIKKA_WORKFLOW_QUEUE_PUBLIC_KEY: Buffer.alloc(32, 2).toString('base64'),
    MIKKA_BUSINESS_WORLD_TOKEN: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'.repeat(2) }
  verifyConfiguration(bindings)
  for (const key of ['MIKKA_DEPLOYMENT_ID','MIKKA_WORKFLOW_QUEUE_PUBLIC_KEY','MIKKA_BUSINESS_WORLD_TOKEN','WORKFLOW_TARGET_WORLD']) {
    assert.throws(() => verifyConfiguration({ ...bindings, [key]: '' }), /PRIVATE_BINDINGS_REQUIRED/)
  }
  assert.throws(() => verifyConfiguration({ ...bindings, MIKKA_EVE_ORIGIN: 'https://other.example' }), /PRIVATE_BINDINGS_REQUIRED/)
})

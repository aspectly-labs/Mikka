import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { INHERITED_OBJECT_STORAGE_ENV, stripInheritedObjectStorage } from './object-storage-env.mjs'

test('dev:local strips inherited object storage while preserving ordinary environment', () => {
  const inherited = Object.fromEntries(INHERITED_OBJECT_STORAGE_ENV.map(key => [key, `inherited-${key}`]))
  const env = { ...inherited, DATABASE_URL: 'postgres://dev:pw@127.0.0.1:5432/mikka_dev_e2e', UNRELATED: 'kept' }
  const stripped = stripInheritedObjectStorage(env)
  for (const key of INHERITED_OBJECT_STORAGE_ENV) assert.equal(stripped[key], undefined, `${key} must not reach local product children`)
  assert.equal(stripped.UNRELATED, 'kept')
  assert.equal(stripped.DATABASE_URL, env.DATABASE_URL)
  assert.equal(env.S3_BUCKET, 'inherited-S3_BUCKET', 'the parent environment is not mutated')
})

test('dev:local applies object-storage isolation before spawning product children', () => {
  const source = readFileSync(new URL('../dev-local.mjs', import.meta.url), 'utf8')
  assert.match(source, /stripInheritedObjectStorage\(process\.env\)/)
  assert.match(source, /MIKKA_DEV_SKIP_ENV_FILES: '1'/, 'product children must not reload env files after object storage was stripped')
  assert.ok(source.indexOf('stripInheritedObjectStorage(process.env)') < source.indexOf("spawn(process.execPath, ['apps/api/scripts/dev.mjs'"), 'the API child must use the isolated environment')
})

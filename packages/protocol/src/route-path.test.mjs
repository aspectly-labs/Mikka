import assert from 'node:assert/strict'
import { test } from 'vitest'
import { releaseRoutePath, versionPath } from './route-path.mjs'

test('release route comparison decodes only valid RFC 3986 unreserved escapes', () => {
  assert.equal(versionPath, '/mikka/api/version')
  assert.equal(releaseRoutePath('/mikka/api/version'), '/mikka/api/version')
  assert.equal(releaseRoutePath('/mikka/%61pi/%76ersion'), '/mikka/api/version')
  assert.equal(releaseRoutePath('/x/%41%5a%61%7a%30%39%2e%5f%7e%2d'), '/x/AZaz09._~-')
  for (const reserved of ['%2F', '%3F', '%23', '%25', '%20']) assert.equal(releaseRoutePath(`/x/${reserved}`), `/x/${reserved}`)
})

test('malformed percent encoding is never partially decoded', () => {
  for (const path of ['/%', '/%2', '/%GG', '/%E0%A4%A', '/ok%41/%E0%A4%A']) assert.equal(releaseRoutePath(path), path)
})

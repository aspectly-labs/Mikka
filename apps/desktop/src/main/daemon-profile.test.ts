import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accountDataDir } from '@mikka/daemon/paths'
import { daemonDataDir } from './daemon-profile'

test('CLI and desktop select a profile by the complete server base and signed-in owner', () => {
  const profile = (serverUrl:string, ownerId='a') => daemonDataDir({serverUrl,ownerId}, 'dev')
  const first=profile('https://Host.example:443/app/')
  assert.equal(first,accountDataDir('dev','https://host.example/app','a'))
  assert.notEqual(first,profile('https://host.example/app','b'))
  assert.notEqual(first,profile('https://host.example/team'))
  assert.notEqual(first,profile('https://others.example/app'))
  assert.throws(()=>profile('https://host.example/app',''))
})

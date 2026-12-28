import test from 'node:test'
import assert from 'node:assert/strict'
import { storedWritePermissions } from './write-policy'

test('stored permissions keep every explicit choice and read a legacy ask as allow', () => {
  assert.deepEqual(storedWritePermissions.parse({}), {})
  assert.deepEqual(storedWritePermissions.parse({ network: 'deny', write_document: 'ask', slack: 'allow' }),
    { network: 'deny', write_document: 'allow', slack: 'allow' })
  for (const raw of [[], null, { write_document: 'other' }, { 'Bad-Key': 'deny' }])
    assert.equal(storedWritePermissions.safeParse(raw).success, false)
})

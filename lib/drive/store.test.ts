import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyDriveWrite } from './store.ts'

test('invalid writes are refused before checking out a database connection', async () => {
  const database = { connect: () => assert.fail('unexpected connection') }
  const actor = { ownerId: 'owner', authorName: 'Alex' }
  const scope = { ownerId: actor.ownerId, volumeId: 'vol_01ARZ3NDEKTSV4RRFFQ69G5FAV', driveScope: 'user' } as const
  await assert.rejects(applyDriveWrite(database, scope, actor, {
    expectedDigest: null, mutationId: 'short', changes: [{ op: 'delete', path: 'a.txt' }],
  }), { code: 'drive_write_invalid', status: 422 })
  await assert.rejects(applyDriveWrite(database, scope, actor, {
    expectedDigest: null, mutationId: 'mut_empty', changes: [],
  }), { code: 'drive_limit_exceeded', status: 422 })
})

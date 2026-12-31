import assert from 'node:assert/strict'
import test from 'node:test'
import { accountDisplayLabels } from './model-account-labels'

test('account labels count each source once and extend only colliding suffixes', () => {
  const labels = accountDisplayLabels([
    ['subscription:first-a12345678', 'Work'],
    ['subscription:second-b12345678', ' Work '],
    ['subscription:third-c87654321', 'Work'],
    ['subscription:personal', 'Personal'],
    ['subscription:personal', 'Personal'],
    ['api_key:personal', 'Personal ····1234'],
  ])
  assert.deepEqual([...labels.values()], [
    'Work …a12345678', 'Work …b12345678', 'Work …654321', 'Personal', 'Personal ····1234',
  ])
})

test('unnamed connections get a single distinguishing ID suffix', () => {
  assert.deepEqual([...accountDisplayLabels([
    ['subscription:one-a123456', null],
    ['subscription:two-b123456', '  '],
    ['subscription:three-654321', undefined],
  ]).values()], ['…a123456', '…b123456', '…654321'])
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'vitest'
import { liveUntil, machineGrant, sameGrant, TASK_MACHINE_SIZES, workspaceName, verifyCheckpoint } from './task-machine-grant.mjs'

const now = Date.now()
const scope = { ownerId: 'owner', workspaceId: randomUUID(), taskId: randomUUID(), runId: randomUUID(),
  operationId: randomUUID(), expiresAt: now + 300_000, repositoryKey: 'v2/github.com/owner/repo' }

test('task workspaces and fenced run ownership have independent lifetimes', () => {
  const grant = machineGrant(scope)
  const next = machineGrant({ ...scope, runId: randomUUID(), operationId: randomUUID() })
  assert.equal(workspaceName(next), workspaceName(grant))
  assert.equal(sameGrant(next, grant), false)
  for (const change of [{ ownerId: 'other' }, { workspaceId: randomUUID() }, { taskId: randomUUID() }, { repositoryKey: 'v2/github.com/owner/other' }]) {
    const other = machineGrant({ ...scope, ...change })
    assert.notEqual(workspaceName(other), workspaceName(grant))
    assert.equal(sameGrant(other, grant), false)
  }
  assert.throws(() => machineGrant({ ...scope, repositoryKey: 'https://user:token@example.invalid/repo' }), /Invalid/)
  assert.throws(() => machineGrant({ ...scope, taskId: '../other' }), /Invalid/)
})

test('the task machine catalogue is the single wire allowlist shared with application pricing', () => {
  assert.deepEqual(Object.keys(TASK_MACHINE_SIZES), ['standard-1', 'standard-2', 'standard-3', 'standard-4', 'standard-4-16'])
  assert.deepEqual(TASK_MACHINE_SIZES['standard-4-16'], { vcpu: 4, gib: 16 })
})

test('a grant may carry the billed machine size; unknown sizes are rejected', () => {
  assert.equal(machineGrant({ ...scope, size: 'standard-4' }).size, 'standard-4')
  assert.equal(machineGrant({ ...scope, size: 'standard-4-16' }).size, 'standard-4-16',
    'the Worker trusts the API quota gate and accepts every catalogued size')
  assert.equal('size' in machineGrant(scope), false)
  for (const bad of ['huge', 'standard-4-17', 4, null, ' standard-4']) {
    assert.throws(() => machineGrant({ ...scope, size: bad }), /Invalid task machine grant/, String(bad))
  }
})

test('only a live prepaid lease retains compute; there is no fixed run length', () => {
  assert.equal(liveUntil(scope, now), scope.expiresAt)
  assert.equal(liveUntil({ expiresAt: now + 6 * 3_600_000 }, now), now + 6 * 3_600_000)
  assert.throws(() => liveUntil({ expiresAt: now - 1 }, now), /expired/)
})

test('a required recovery cannot silently open another instance, stale R2 data, or a fresh directory', () => {
  const pin = {instanceId:'a'.repeat(64),id:randomUUID(),sha256:'b'.repeat(64)}
  const grant = machineGrant({...scope,requiredCheckpoint:pin})
  assert.deepEqual(grant.requiredCheckpoint,pin)
  verifyCheckpoint(grant.requiredCheckpoint,pin.instanceId,{id:pin.id,sha256:pin.sha256})
  assert.throws(()=>verifyCheckpoint(pin,'c'.repeat(64),pin))
  for (const saved of [null,{...pin,id:randomUUID()},{...pin,sha256:'d'.repeat(64)}]) assert.throws(()=>verifyCheckpoint(pin,pin.instanceId,saved))
  for (const field of ['id','instanceId','sha256']) assert.throws(()=>machineGrant({...scope,requiredCheckpoint:{...pin,[field]:'wrong'}}))
})

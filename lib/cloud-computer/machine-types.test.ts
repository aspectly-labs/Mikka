import assert from 'node:assert/strict'
import test from 'node:test'
import { AuthenticationError, NotFoundError, Sandbox, SandboxNotFoundError, type SandboxInfo } from 'e2b'
import { E2BKeyError } from '@/lib/secrets/flag'
import {
  e2bApiOptions,
  e2bErrorStatus,
  findUniqueE2bSandbox,
  isActiveRunStatus,
  isBoundThreadMachine,
  isE2bDefinitiveRefusal,
  isE2bSandboxGone,
  isE2bSnapshotUnusable,
  isTerminalRunStatus,
  isTimestampLive,
  lifecycleRetryDelayMs,
  parseSponsoredLifecycleState,
  sha256Hex,
  timestampMs,
  validateHttpsWorkerOrigin,
  type ThreadMachineRecord,
} from './machine-types'

test('run status predicates separate terminal and active statuses cleanly', () => {
  for (const s of ['succeeded', 'failed', 'stopped', 'cancelled']) {
    assert.equal(isTerminalRunStatus(s), true)
    assert.equal(isActiveRunStatus(s), false)
  }
  for (const s of ['queued', 'preparing', 'running', 'waiting_input']) {
    assert.equal(isActiveRunStatus(s), true)
    assert.equal(isTerminalRunStatus(s), false)
  }
  for (const s of [null, undefined, '', 'paused', 'unknown']) {
    assert.equal(isTerminalRunStatus(s), false)
    assert.equal(isActiveRunStatus(s), false)
  }
})

test('timestamp helpers parse Date, ISO string, epoch ms, and null safely', () => {
  const now = 1_700_000_000_000
  assert.equal(timestampMs(null), 0)
  assert.equal(timestampMs(undefined), 0)
  assert.equal(timestampMs(now), now)
  assert.equal(timestampMs(new Date(now)), now)
  assert.equal(timestampMs(new Date(now).toISOString()), now)
  assert.equal(isTimestampLive(now + 1, now), true)
  assert.equal(isTimestampLive(now, now), false)
  assert.equal(isTimestampLive(null, now), false)
  assert.equal(lifecycleRetryDelayMs(1), 5_000)
  assert.equal(lifecycleRetryDelayMs(3), 20_000)
  assert.equal(lifecycleRetryDelayMs(20), 300_000)
})

test('isBoundThreadMachine narrows ThreadMachineRecord to non-ended bound machines', () => {
  const base = {
    runId: 'run-1', ownerId: 'u-1', workspaceId: 'w-1', botId: 'b-1', issueId: null,
    snapshotId: 'snap', templateKind: 'claude', operationId: 'op-1', deviceId: null, repoId: null,
    epoch: 1, workerLeaseId: null, workerLeaseUntil: null, runningSince: null, computeSeconds: 0,
    lastActiveAt: null, lifecycleAt: null, lifecycle: {}, snapshotState: 'none',
    snapshotOperationId: null, filesystemSnapshotId: null, environmentSnapshotId: null, restoreStartedAt: null,
  }
  const bound: ThreadMachineRecord = { ...base, state: 'running', sandboxId: 'sbx-1' }
  const unbound: ThreadMachineRecord = { ...base, state: 'restore', sandboxId: null }
  const ended: ThreadMachineRecord = { ...base, state: 'ended', sandboxId: 'sbx-1' }

  assert.equal(isBoundThreadMachine(bound), true)
  assert.equal(isBoundThreadMachine(unbound), false)
  assert.equal(isBoundThreadMachine(ended), false)
  assert.equal(isBoundThreadMachine(null), false)
})

test('parseSponsoredLifecycleState parses raw JSONB lifecycle once at boundary', () => {
  const iso = '2026-12-25T18:00:00.000Z'
  const parsed = parseSponsoredLifecycleState({
    sponsoredUntil: iso,
    sponsoredChunks: 3,
    sponsoredAppliedChunks: 2,
    sponsoredUnfunded: true,
    portableCompute: true,
    sponsoredSize: 'standard-3',
  })
  assert.deepEqual(parsed, {
    deadlineMs: Date.parse(iso),
    chunks: 3,
    appliedChunks: 2,
    unfunded: true,
    metered: true,
    size: 'standard-3',
  })

  const empty = parseSponsoredLifecycleState({ sponsoredUntil: 'not-a-date', sponsoredChunks: 1.5, sponsoredSize: 'bogus' })
  assert.deepEqual(empty, {
    deadlineMs: null,
    chunks: 1,
    appliedChunks: null,
    unfunded: false,
    metered: false,
    size: null,
  })
})

test('canonical E2B error classifiers distinguish gone, snapshot-unusable, and definitive refusals', () => {
  assert.equal(e2bErrorStatus({ status: 404 }), 404)
  assert.equal(e2bErrorStatus({ statusCode: 400 }), 400)
  assert.equal(e2bErrorStatus({ status: '404' }), undefined)
  assert.equal(e2bErrorStatus(null), undefined)

  assert.equal(isE2bSandboxGone(new SandboxNotFoundError('gone')), true)
  assert.equal(isE2bSandboxGone(new NotFoundError('gone')), true)
  assert.equal(isE2bSandboxGone({ status: 404 }), true)
  assert.equal(isE2bSandboxGone({ status: 503 }), false)

  assert.equal(isE2bSnapshotUnusable({ status: 400 }), true)
  assert.equal(isE2bSnapshotUnusable({ statusCode: 404 }), true)
  assert.equal(isE2bSnapshotUnusable({ status: 500 }), false)

  assert.equal(isE2bDefinitiveRefusal(new AuthenticationError('bad key')), true)
  assert.equal(isE2bDefinitiveRefusal(Object.assign(new E2BKeyError('e2b_unavailable', 'wrapped'), { cause: { status: 403 } })), true)
  assert.equal(isE2bDefinitiveRefusal({ status: 401 }), true)
  assert.equal(isE2bDefinitiveRefusal({ status: 502 }), false)
})

test('findUniqueE2bSandbox returns found, missing, or throws on ambiguous/mismatched allocations', async () => {
  const originalList = Sandbox.list
  try {
    const match = { sandboxId: 'sbx-1', metadata: { application: 'mikka', operationId: 'op-1' } } as unknown as SandboxInfo
    Sandbox.list = (() => ({ hasNext: false, nextItems: async () => [match] })) as unknown as typeof Sandbox.list
    const found = await findUniqueE2bSandbox({ application: 'mikka', operationId: 'op-1' }, { apiKey: 'k' }, () => new Error('ambiguous'))
    assert.deepEqual(found, { kind: 'found', sandbox: match })

    Sandbox.list = (() => ({ hasNext: false, nextItems: async () => [] })) as unknown as typeof Sandbox.list
    const missing = await findUniqueE2bSandbox({ application: 'mikka', operationId: 'op-1' }, { apiKey: 'k' }, () => new Error('ambiguous'))
    assert.deepEqual(missing, { kind: 'missing' })

    Sandbox.list = (() => ({ hasNext: true, nextItems: async () => [match] })) as unknown as typeof Sandbox.list
    await assert.rejects(() => findUniqueE2bSandbox({ application: 'mikka', operationId: 'op-1' }, { apiKey: 'k' }, () => new Error('ambiguous')), /ambiguous/)

    Sandbox.list = (() => ({ hasNext: false, nextItems: async () => [{ sandboxId: 'sbx-2', metadata: { application: 'mikka', operationId: 'other' } }] })) as unknown as typeof Sandbox.list
    await assert.rejects(() => findUniqueE2bSandbox({ application: 'mikka', operationId: 'op-1' }, { apiKey: 'k' }, () => new Error('ambiguous')), /ambiguous/)
  } finally {
    Sandbox.list = originalList
  }
})

test('validateHttpsWorkerOrigin enforces HTTPS, no credentials, and optional strict query/hash rejection', () => {
  assert.equal(validateHttpsWorkerOrigin('https://worker.mikka.example')?.origin, 'https://worker.mikka.example')
  assert.equal(validateHttpsWorkerOrigin('http://worker.mikka.example'), null)
  assert.equal(validateHttpsWorkerOrigin('https://user:pass@worker.mikka.example'), null)
  assert.equal(validateHttpsWorkerOrigin('not-a-url'), null)
  assert.equal(validateHttpsWorkerOrigin('https://worker.mikka.example?x=1', false)?.hostname, 'worker.mikka.example')
  assert.equal(validateHttpsWorkerOrigin('https://worker.mikka.example?x=1', true), null)
  assert.equal(validateHttpsWorkerOrigin('https://worker.mikka.example#frag', true), null)
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(e2bApiOptions('secret-key', { timeoutMs: 1_000 }).timeoutMs, 1_000)
})

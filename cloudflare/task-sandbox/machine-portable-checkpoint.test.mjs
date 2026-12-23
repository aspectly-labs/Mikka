import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { machineGrant, workspaceName } from '@mikka/protocol/task-machine-grant'
import { TASK_WORKSPACE_PREFIX, TASK_WORKSPACE_SUFFIX } from '@mikka/protocol/task-workspace-storage'

const ports = {
  'cloudflare:workers': `
    export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env } }
    export class DurableObject extends WorkerEntrypoint {}
    export class RpcTarget {}
  `,
  '@cloudflare/sandbox': `
    export class DirectoryBackupGateway {}
    export class SandboxFileError extends Error { static is(error) { return error instanceof this } }
    export class Files {
      constructor(container) { this.container = container }
      async mkdir() {}
      async lstat(path) {
        const bytes = this.container.files.get(path)
        if (bytes) return { type: 'file', size: BigInt(bytes.length) }
        if ([...this.container.files.keys()].some(key => key.startsWith(path + '/'))) return { type: 'directory' }
        throw Object.assign(new SandboxFileError('missing fixture file'), { code: 'ENOENT' })
      }
      async readFile(path) { return new Blob([this.container.files.get(path)]) }
      async writeFile(path, bytes) { return this.container.writeBytes(path, bytes) }
      async remove(path) { this.container.files.delete(path) }
    }
    export class DirectoryBackup {
      constructor(container, _gateway, { prefix }) { this.container = container; this.prefix = prefix }
      async backup() { return this.container.backup(this.prefix) }
      async restore(record) { this.container.restore(this.prefix, record) }
    }
  `,
}
const hooks = registerHooks({ resolve(specifier, context, next) {
  return Object.hasOwn(ports, specifier)
    ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(ports[specifier]) }
    : next(specifier, context)
} })
let TaskMachines, TaskMachine, TaskCapacity
try { ({ default: TaskMachines, TaskMachine, TaskCapacity } = await import('./machine.mjs')) } finally { hooks.deregister() }

const marker = '/workspace/prior-checkout.txt'
const previous = new TextEncoder().encode('the last valid Task checkout')
const portableBytes = new TextEncoder().encode('synthetic portable archive stream')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const portableWorkspace = { size: portableBytes.byteLength, sha256: digest(portableBytes), headSha: 'a'.repeat(40) }
const instance = 'b'.repeat(64)
const portablePath = run => '/workspace/portable-workspaces/' + run.runId + '.tar.zst'
const archiveKey = record => TASK_WORKSPACE_PREFIX + instance + '/' + record.id + TASK_WORKSPACE_SUFFIX
const stream = () => new Blob([portableBytes]).stream()
// Normal file and stop calls carry the operation, not its optional archive receipt.
function ordinaryGrant(run) {
  const grant = { ...run }
  delete grant.portableWorkspace
  return grant
}

function durableStorage() {
  const records = new Map()
  const storage = {
    rejectStagingPut: false,
    async get(key) { return structuredClone(records.get(key)) },
    async put(key, value) {
      if (key === 'run' && value.portableStaged && this.rejectStagingPut) throw Error('fixture: stage acknowledgment did not commit')
      for (const [name, data] of typeof key === 'string' ? [[key, value]] : Object.entries(key))
        records.set(name, structuredClone(data))
    },
    async delete(key) { return records.delete(key) },
    async list({ prefix }) { return new Map([...records].filter(([key]) => key.startsWith(prefix))) },
    async setAlarm() {},
    async deleteAlarm() {},
    async transaction(operation) { return operation(storage) },
  }
  return { records, storage }
}

function fixture() {
  const identity = { ownerId: 'fixture-owner', workspaceId: randomUUID(), taskId: randomUUID(), repositoryKey: 'v2/github.com/fixture/task' }
  const grant = extra => machineGrant({ ...identity, runId: randomUUID(), operationId: randomUUID(),
    expiresAt: Date.now() + 300_000, ...extra })
  const active = durableStorage(), slots = durableStorage()
  const objects = new Map()
  const container = {
    running: false, destroyConfirmed: true, images: { task: 'fixture-image' }, files: new Map(), backups: 0,
    start({ image, enableInternet }) {
      assert.equal(image, this.images.task)
      assert.equal(enableInternet, false)
      assert.equal(this.running, false, 'new lease must not restart over a live writer')
      this.running = true
    },
    monitor() { return new Promise(() => {}) },
    async setInactivityTimeout() {},
    async destroy() { if (this.destroyConfirmed) this.stopped() },
    stopped() { this.running = false; this.files.clear() },
    async writeBytes(path, bytes) {
      if (bytes instanceof Uint8Array) { this.files.set(path, bytes.slice()); return }
      this.files.set(path, new Uint8Array())
      for await (const chunk of bytes) this.files.set(path, Buffer.concat([this.files.get(path), chunk]))
    },
    async exec([command, ...args]) {
      let exitCode = 0
      if (command === '/bin/sh') {
        // Model the container's existing file length/digest check and rename.
        const [source, target, size, sha256] = args.slice(-4)
        const contents = this.files.get(source)
        if (String(contents?.byteLength) !== size || digest(contents) !== sha256) exitCode = 1
        else { this.files.set(target, Uint8Array.from(contents)); this.files.delete(source) }
      } else if (command === '/usr/bin/rm') {
        const directory = args.at(-1)
        for (const path of this.files.keys()) if (path.startsWith(directory + '/')) this.files.delete(path)
      } else assert.equal(command, '/usr/bin/install', 'only the real staging operations should need a container command')
      return { async output() { return { exitCode } } }
    },
    backup(prefix) {
      this.backups++
      const files = structuredClone(this.files)
      const serialized = JSON.stringify([...files])
      const record = { id: randomUUID(), size: Buffer.byteLength(serialized), sha256: digest(serialized),
        dir: '/workspace', format: 'tar+zstd/1' }
      objects.set(prefix + record.id + TASK_WORKSPACE_SUFFIX, files)
      return record
    },
    restore(prefix, record) {
      const files = objects.get(prefix + record.id + TASK_WORKSPACE_SUFFIX)
      if (!files) throw Error('fixture checkpoint unavailable')
      this.files = structuredClone(files)
    },
  }
  const bucket = {
    async list({ prefix }) {
      return { objects: [...objects.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })), truncated: false }
    },
    async delete(keys) { for (const key of keys) objects.delete(key) },
  }
  const capacity = new TaskCapacity({ storage: slots.storage }, {})
  let ready, machine
  const ctx = { id: instance, container, storage: active.storage, exports: { DirectoryBackupGateway: {} },
    blockConcurrencyWhile(operation) { ready = operation() } }
  const env = {
    TASKS: {
      getByName(name) { assert.equal(name, workspaceName(identity)); return machine },
      idFromName(name) { assert.equal(name, workspaceName(identity)); return instance },
    },
    CAPACITY: { getByName(name) { assert.equal(name, 'workspace:' + identity.workspaceId); return capacity } },
    WORKSPACES: bucket,
  }
  return { grant, container, objects, records: active.records, storage: active.storage, slots: slots.records,
    alarm: () => machine.alarm(),
    async coldWorker() {
      machine = new TaskMachine(ctx, env)
      await ready
      return new TaskMachines({}, env)
    },
  }
}

async function seedLegacy(f, worker) {
  const grant = f.grant()
  assert.equal((await worker.open(grant)).restored, false)
  const edit = await worker.writeFile(grant, marker, previous)
  assert.deepEqual(await worker.readFile(grant, marker), previous)
  const stopped = await worker.park(grant)
  const saved = f.records.get('checkpoint')
  assert.equal(stopped.checkpoint.id, saved.id)
  assert.equal(f.objects.has(archiveKey(edit)), false)
  assert.deepEqual(f.objects.get(archiveKey(saved)).get(marker), previous)
  return saved
}

async function assertLegacyRecovery(f, worker, saved) {
  const requiredCheckpoint = { instanceId: instance, id: saved.id, sha256: saved.sha256 }
  const recovery = f.grant({ requiredCheckpoint })
  assert.equal((await worker.open(recovery)).restored, true)
  assert.deepEqual(await worker.readFile(recovery, marker), previous)
}

test('aborted portable stage preserves the previous manifest through uncertain park and alarm retry', async () => {
  const f = fixture(), worker = await f.coldWorker(), saved = await seedLegacy(f, worker)
  const pending = f.grant({ portableWorkspace })
  assert.equal((await worker.open(pending)).restored, false)
  assert.equal(await worker.readFile(pending, marker), null)
  const bytes = new ReadableStream({
    start(controller) { controller.enqueue(portableBytes.subarray(0, 3)) },
    pull(controller) { controller.error(Error('fixture: transfer interrupted')) },
  })
  await assert.rejects(worker.stagePortableArchive(pending, bytes), /transfer interrupted/)
  assert.equal(f.records.get('run').portableStaged, undefined)
  assert.equal(f.container.files.size, 0, 'failed stage cleaned up partial bytes')
  const backups = f.container.backups

  f.container.destroyConfirmed = false
  await assert.rejects(worker.park(ordinaryGrant(pending)), /Task machine stop unconfirmed/)
  assert.equal(f.records.get('run').state, 'stopping')
  assert.equal(f.slots.size, 1)
  assert.equal(f.records.has('closed-operation:' + pending.operationId), false)
  assert.deepEqual(f.records.get('checkpoint'), saved, 'an unstaged stop must never replace the last good manifest')

  const restarted = await f.coldWorker()
  await assert.rejects(restarted.open(f.grant()), /Task machine already has a writer/)
  f.container.destroyConfirmed = true
  await f.alarm()
  const stopped = await restarted.status(ordinaryGrant(pending))
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.checkpoint, undefined, 'the abandoned operation did not produce a recovery checkpoint')
  assert.deepEqual(await restarted.park(ordinaryGrant(pending)), stopped)
  assert.equal(f.records.get('closed-operation:' + pending.operationId), true)
  assert.equal(f.slots.size, 0)
  assert.equal(f.container.backups, backups)
  assert.deepEqual([...f.objects.keys()], [archiveKey(saved)])
  await assertLegacyRecovery(f, restarted, saved)
})

test('an unstaged portable lease with no transfer attempt can expire without changing the prior archive', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01T00:00:00Z') })
  const f = fixture(), worker = await f.coldWorker(), saved = await seedLegacy(f, worker)
  const pending = f.grant({ portableWorkspace })
  await worker.open(pending)
  t.mock.timers.setTime(pending.expiresAt + 1)
  await f.alarm()

  const stopped = await worker.status(ordinaryGrant(pending))
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.outcome, 'deadline')
  assert.equal(stopped.checkpoint, undefined)
  assert.equal(f.slots.size, 0)
  assert.deepEqual(f.records.get('checkpoint'), saved)
  assert.deepEqual([...f.objects.keys()], [archiveKey(saved)])
})

for (const providerLost of [false, true]) {
  test(providerLost
    ? 'provider loss cannot claim the prior checkpoint when verified bytes lack a durable staging receipt'
    : 'park after restart cannot save verified bytes without a durable staging receipt', async () => {
    const f = fixture(), worker = await f.coldWorker(), saved = await seedLegacy(f, worker)
    const pending = f.grant({ portableWorkspace }), operation = ordinaryGrant(pending)
    await worker.open(pending)
    f.storage.rejectStagingPut = true
    await assert.rejects(worker.stagePortableArchive(pending, stream()), /acknowledgment did not commit/)
    f.storage.rejectStagingPut = false
    assert.deepEqual(f.container.files.get(portablePath(pending)), portableBytes)
    assert.equal(f.records.get('run').portableStaged, undefined, 'guest bytes alone are not a committed stage receipt')

    if (providerLost) f.container.stopped()
    const restarted = await f.coldWorker()
    const stopped = providerLost ? await restarted.status(operation) : await restarted.park(operation)
    assert.equal(stopped.state, 'stopped')
    assert.equal(stopped.outcome, providerLost ? 'interrupted' : 'settled')
    assert.equal(stopped.checkpoint, undefined, 'do not mint a checkpoint or return one from another operation')
    assert.equal(f.slots.size, 0)
    assert.deepEqual(f.records.get('checkpoint'), saved)
    assert.deepEqual([...f.objects.keys()], [archiveKey(saved)])
    await assertLegacyRecovery(f, restarted, saved)
  })
}

test('only a durable staged transfer allows normal file writes and removals to publish checkpoints', async () => {
  const f = fixture(), worker = await f.coldWorker(), saved = await seedLegacy(f, worker)
  const pending = f.grant({ portableWorkspace }), operation = ordinaryGrant(pending)
  await worker.open(pending)
  await assert.rejects(worker.writeFile(operation, marker, previous), /Portable task workspace is not staged/)
  await assert.rejects(worker.removePath(operation, marker, { force: true }), /Portable task workspace is not staged/)
  assert.equal(await worker.readFile(operation, marker), null)
  assert.deepEqual(f.records.get('checkpoint'), saved)
  assert.deepEqual([...f.objects.keys()], [archiveKey(saved)])

  await worker.stagePortableArchive(pending, stream())
  const written = await worker.writeFile(operation, marker, previous)
  assert.deepEqual(await worker.readFile(operation, marker), previous)
  const removed = await worker.removePath(operation, marker)
  assert.notEqual(removed.id, written.id)
  assert.equal(await worker.readFile(operation, marker), null)
  assert.deepEqual([...f.objects.keys()], [archiveKey(removed)])
})

test('a verified portable stage stays eligible for normal checkpoint and recovery after a Worker restart', async () => {
  const f = fixture(), worker = await f.coldWorker(), saved = await seedLegacy(f, worker)
  const run = f.grant({ portableWorkspace })
  assert.equal((await worker.open(run)).restored, false)
  assert.deepEqual(await worker.stagePortableArchive(run, stream()), portableWorkspace)
  assert.equal(f.records.get('run').portableStaged, true)
  assert.deepEqual(f.records.get('checkpoint'), saved, 'staging on its own does not replace the committed state')

  const restarted = await f.coldWorker()
  const stopped = await restarted.park(ordinaryGrant(run))
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.outcome, 'settled')
  assert.notEqual(stopped.checkpoint.id, saved.id)
  assert.deepEqual([...f.objects.keys()], [archiveKey(stopped.checkpoint)])
  const recovery = f.grant({ requiredCheckpoint: { instanceId: instance, id: stopped.checkpoint.id, sha256: stopped.checkpoint.sha256 } })
  assert.equal((await restarted.open(recovery)).restored, true)
  assert.equal(await restarted.readFile(recovery, marker), null)
  assert.deepEqual(await restarted.readFile(recovery, portablePath(run)), portableBytes)
})

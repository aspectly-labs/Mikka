import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { TASK_WORKSPACE_PREFIX, TASK_WORKSPACE_SUFFIX } from '@mikka/protocol/task-workspace-storage'

const sandbox = [
  'export class DirectoryBackup {',
  '  constructor(container, _gateway, { binding, prefix }) {',
  '    if (binding !== "WORKSPACES" || !prefix.endsWith("/")) throw Error("Unexpected fixture backup storage")',
  '    this.container = container; this.prefix = prefix',
  '  }',
  '  async backup({dir, exclude}) {',
  '    this.container.events.push(["backup", this.prefix, dir, exclude])',
  '    return this.container.save(this.prefix, this.container.contents, dir)',
  '  }',
  '  async restore(record, {dir}) {',
  '    this.container.events.push(["restore", this.prefix, dir])',
  '    const archived = this.container.objects.get(this.prefix + record.id + ".tar.zst")',
  '    if (!archived || archived.record.sha256 !== record.sha256 || archived.record.size !== record.size)',
  '      throw Error("Expected fixture archive unavailable")',
  '    this.container.contents = archived.contents',
  '  }',
  '}',
].join('\n')

const hooks = registerHooks({ resolve(specifier, context, next) {
  return specifier === '@cloudflare/sandbox'
    ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(sandbox) }
    : next(specifier, context)
} })
let TaskWorkspace
try { ({ TaskWorkspace } = await import('./workspace.mjs')) } finally { hooks.deregister() }

const taskId = 'a'.repeat(64)
const taskPrefix = TASK_WORKSPACE_PREFIX + taskId + '/'
const threadA = 'aaa11111-0000-4000-8000-000000000001'
const threadB = 'bbb22222-0000-4000-8000-000000000002'
const threadPrefix = id => taskPrefix + 'threads/v1/' + id + '/'
const threadManifest = id => 'checkpoint:thread:v1:' + id
const objectKey = (prefix, record) => prefix + record.id + TASK_WORKSPACE_SUFFIX

function fixture() {
  let archiveNo = 0
  const state = { manifests: new Map(), objects: new Map(), events: [], deleted: [], lists: [], writes: [], interrupted: undefined }
  const save = (prefix, contents, dir) => {
    const ordinal = String(++archiveNo).padStart(12, '0')
    const record = { id: '11111111-0000-4000-8000-' + ordinal, dir, format: 'tar+zstd/1',
      size: Buffer.byteLength(contents), sha256: createHash('sha256').update(contents).digest('hex') }
    state.objects.set(objectKey(prefix, record), { contents, record })
    return record
  }
  const bucket = {
    async list({ prefix, delimiter, cursor }) {
      state.lists.push({ prefix, delimiter, cursor })
      const groups = new Map()
      for (const key of state.objects.keys()) {
        if (!key.startsWith(prefix)) continue
        const segment = delimiter ? key.slice(prefix.length).indexOf(delimiter) : -1
        if (segment < 0) groups.set(key, true)
        else groups.set(key.slice(0, prefix.length + segment + 1), false)
      }
      // A prefix-only page can still have a cursor and more direct objects.
      const keys = [...groups.keys()].sort().filter(key => !cursor || key > cursor)
      const page = keys.slice(0, 1)
      return {
        objects: page.filter(key => groups.get(key)).map(key => ({ key })),
        delimitedPrefixes: page.filter(key => !groups.get(key)),
        truncated: keys.length > page.length, cursor: page[0],
      }
    },
    async delete(keys) {
      state.deleted.push(...keys)
      for (const key of keys) state.objects.delete(key)
    },
  }
  const storage = {
    async get(key) { return structuredClone(state.manifests.get(key)) },
    async put(key, value) {
      if (state.interrupted === key) throw Error('Synthetic manifest commit interrupted')
      state.writes.push(key)
      state.manifests.set(key, structuredClone(value))
    },
  }
  return { state,
    seedLegacy(contents) {
      const saved = save(taskPrefix, contents, '/workspace')
      state.manifests.set('checkpoint', structuredClone(saved))
      return saved
    },
    open(threadId, Workspace = TaskWorkspace) {
      const container = { contents: '', save, events: state.events, objects: state.objects }
      const workspace = new Workspace({ id: taskId, storage, container, exports: { DirectoryBackupGateway: {} } }, bucket, threadId)
      return { workspace, container,
        async checkpoint(contents) { container.contents = contents; return workspace.checkpoint() } }
    },
  }
}

async function assertRestores(view, contents) {
  assert.equal(await view.workspace.restore(), true)
  assert.equal(view.container.contents, contents)
}

test('keeps the existing Task checkpoint and isolates fresh and continuing Threads across cold instances', async () => {
  const f = fixture()
  const legacy = f.seedLegacy('existing Task checkout')
  await assertRestores(f.open(), 'existing Task checkout')
  assert.deepEqual(f.state.writes, [], 'opening old storage does not rewrite or migrate it')

  const a = f.open(threadA)
  assert.equal(await a.workspace.restore(), false, 'a fresh Thread does not import the legacy Task checkpoint')
  const savedA = await a.checkpoint('A checkout')
  assert.deepEqual(f.state.events.at(-1), ['backup', threadPrefix(threadA), '/workspace',
    ['.git/credentials', '.git-credentials', '.netrc']])
  const b = f.open(threadB)
  assert.equal(await b.workspace.restore(), false, 'B does not continue A')
  const savedB = await b.checkpoint('B checkout')

  await assertRestores(f.open(threadA), 'A checkout')
  await assertRestores(f.open(threadB), 'B checkout')
  await assertRestores(f.open(threadA), 'A checkout')
  await assertRestores(f.open(), 'existing Task checkout')
  assert.equal((await f.open(threadA).workspace.readCheckpoint()).id, savedA.id)
  assert.equal((await f.open(threadB).workspace.readCheckpoint()).id, savedB.id)
  assert.deepEqual(await f.open().workspace.readCheckpoint(), legacy)
  assert.deepEqual(f.state.writes, [threadManifest(threadA), threadManifest(threadB)])
  assert.deepEqual(await a.workspace.readCheckpoint(), f.state.objects.get(objectKey(threadPrefix(threadA), savedA)).record)
})

test('an interruption before manifest commit prunes only that Thread’s orphan and obsolete archive', async () => {
  const f = fixture()
  const legacy = f.seedLegacy('Task checkout')
  const a = f.open(threadA)
  const obsolete = await a.checkpoint('old A')
  const retained = await a.checkpoint('current A')
  const b = await f.open(threadB).checkpoint('current B')
  const asset = threadPrefix(threadA) + '0-assets/fixture.txt'
  f.state.objects.set(asset, { contents: 'unrelated object' })

  f.state.interrupted = threadManifest(threadA)
  await assert.rejects(a.checkpoint('upload succeeded, manifest interrupted'), /manifest commit interrupted/)
  f.state.interrupted = undefined
  const orphan = [...f.state.objects.keys()].find(key => key.startsWith(threadPrefix(threadA)) &&
    key !== asset && key !== objectKey(threadPrefix(threadA), obsolete) && key !== objectKey(threadPrefix(threadA), retained))
  assert.ok(orphan, 'the external upload succeeded before the failed manifest write')
  await assertRestores(f.open(threadA), 'current A')
  await f.open(threadA).workspace.prune()
  await f.open(threadA).workspace.prune()
  assert.deepEqual(new Set(f.state.deleted), new Set([objectKey(threadPrefix(threadA), obsolete), orphan]))
  assert.ok(f.state.lists.every(call => call.prefix === threadPrefix(threadA) && call.delimiter === '/'))
  assert.ok(f.state.lists.some(call => call.cursor === threadPrefix(threadA) + '0-assets/'),
    'an empty object page with a cursor does not skip the next archives')
  for (const key of [asset, objectKey(taskPrefix, legacy), objectKey(threadPrefix(threadB), b), objectKey(threadPrefix(threadA), retained)])
    assert.ok(f.state.objects.has(key))
})

test('legacy Task writes and cleanup keep nested checkpoint archives readable on upgrade', async () => {
  const f = fixture()
  const obsolete = f.seedLegacy('Task before')
  const savedA = await f.open(threadA).checkpoint('A checkout')
  const savedB = await f.open(threadB).checkpoint('B checkout')
  const legacy = f.open()
  await assertRestores(legacy, 'Task before')
  const task = await legacy.checkpoint('Task after')
  await f.open().workspace.prune()
  assert.deepEqual(f.state.deleted, [objectKey(taskPrefix, obsolete)])
  for (const key of [objectKey(taskPrefix, task), objectKey(threadPrefix(threadA), savedA), objectKey(threadPrefix(threadB), savedB)])
    assert.ok(f.state.objects.has(key))
  assert.ok(f.state.lists.every(call => call.prefix === taskPrefix && call.delimiter === '/'))
  await assertRestores(f.open(), 'Task after')
  await assertRestores(f.open(threadA), 'A checkout')
  await assertRestores(f.open(threadB), 'B checkout')
})

test('a missing committed archive never substitutes a Task or another Thread; malformed scope cannot become legacy', async () => {
  const f = fixture()
  f.seedLegacy('Task checkout')
  await f.open(threadB).checkpoint('B checkout')
  const saved = await f.open(threadA).checkpoint('A checkout')
  f.state.objects.delete(objectKey(threadPrefix(threadA), saved))
  const a = f.open(threadA)
  await assert.rejects(a.workspace.restore(), /Expected fixture archive unavailable/)
  assert.equal(a.container.contents, '')
  assert.deepEqual(f.state.events.at(-1), ['restore', threadPrefix(threadA), '/workspace'])
  for (const invalid of [null, '', threadA.toUpperCase(), threadA + '\n']) {
    assert.throws(() => f.open(invalid), /Invalid Thread checkpoint scope/)
  }
})

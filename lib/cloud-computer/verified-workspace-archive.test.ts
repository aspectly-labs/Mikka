import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { writeTaskArchive } from '@mikka/protocol/node-task-workspace-archive'
import { openVerifiedWorkspaceArchive } from './verified-workspace-archive.ts'

const packed = zstdCompressSync(Buffer.alloc(1024)) // Two terminating tar blocks
const receipt = { size: packed.byteLength, sha256: createHash('sha256').update(packed).digest('hex') }
const identity = (value: string) => value
const bytes = (data: Uint8Array) => new ReadableStream<Uint8Array>({
  start(controller) { controller.enqueue(data); controller.close() },
})

test('opens the upload stream only after the verification pass reaches EOF', async () => {
  let finish!: () => void
  const first = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(packed.subarray(0, 4))
      finish = () => { controller.enqueue(packed.subarray(4)); controller.close() }
    },
  })
  let reads = 0
  const second = bytes(packed)
  const result = openVerifiedWorkspaceArchive(async () => ++reads === 1 ? first : second, receipt, identity)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(reads, 1)
  finish()
  assert.equal(await result, second)
  assert.equal(reads, 2)
  assert.deepEqual(Buffer.from(await new Response(second).arrayBuffer()), packed)
})

test('a wrong byte count or digest never hands a stream to storage', async () => {
  for (const [bad, message] of [
    [{ ...receipt, size: receipt.size - 1 }, /size mismatch/],
    [{ ...receipt, size: receipt.size + 1 }, /checksum mismatch/],
    [{ ...receipt, sha256: '0'.repeat(64) }, /checksum mismatch/],
  ] as const) {
    let reads = 0
    await assert.rejects(openVerifiedWorkspaceArchive(async () => { reads++; return bytes(packed) }, bad, identity), message)
    assert.equal(reads, 1)
  }
})

test('honors the caller’s verification policy before returning the sealed file', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'mikka-archive-policy-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const repo = join(temp, 'worktree')
  execFileSync('git', ['init', '-q', repo])
  await writeFile(join(repo, 'note.txt'), 'sample marker')
  execFileSync('git', ['-C', repo, 'add', 'note.txt'])
  execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture'])
  const file = join(temp, 'capture.zst')
  const manifest = await writeTaskArchive(repo, file)
  const data = await readFile(file)
  let reads = 0
  await assert.rejects(openVerifiedWorkspaceArchive(
    async () => { reads++; return bytes(data) }, manifest, value => value.replaceAll('sample marker', '[masked]'),
  ), /contains a secret/)
  assert.equal(reads, 1)
})

test('preserves the provider error if reopening the verified file fails', async () => {
  const failure = Error('sealed read unavailable')
  let reads = 0
  await assert.rejects(openVerifiedWorkspaceArchive(async () => {
    if (++reads === 2) throw failure
    return bytes(packed)
  }, receipt, identity), error => error === failure)
  assert.equal(reads, 2)
})

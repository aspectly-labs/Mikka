import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import test from 'node:test'
import { promisify } from 'node:util'
import { createZstdCompress, createZstdDecompress } from 'node:zlib'
import { Pool } from 'pg'
import { orderMigrations } from '../../scripts/migration-order.mjs'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from '../../tests/support/drop-test-database'
import { seedAgent, seedIssue, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'
import { loadTaskWorkspaceArchive, prepareTaskWorkspaceArchive, publishTaskWorkspaceArchive, sweepDueTaskWorkspaceArchives, taskWorkspaceArchiveKey } from './task-workspace-archive-store'

const available = disposableDatabase()
if (!available && process.env.REQUIRE_DB === '1') throw new Error('Task archive tests require disposable PostgreSQL')

const headSha = 'a'.repeat(40)

const snapshot = (content: string) => {
  const bytes = Uint8Array.from(Buffer.from(content))
  return { bytes, manifest: { id: randomUUID(), headSha, size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') } }
}

test('real PostgreSQL fences task workspace archives and retains the last verified object', { skip: !available, timeout: 180_000 }, async t => {
  const target = new URL(process.env.E2E_DATABASE_URL!)
  const admin = new Pool({ connectionString: target.href })
  t.after(() => admin.end())
  const database = `task_archive_${randomUUID().replaceAll('-', '')}_e2e`
  await createTestDatabase(admin, database, 'template0')
  target.pathname = `/${database}`
  const pool = new Pool({ connectionString: target.href, max: 1, connectionTimeoutMillis: 2_000 })
  // Explicit cleanup order: the admin pool is needed until the DB is dropped.
  try {
    const directory = new URL('../../drizzle/', import.meta.url)
    for (const file of orderMigrations((await readdir(directory)).filter(name => name.endsWith('.sql')))) {
      await pool.query(await readFile(new URL(file, directory), 'utf8'))
    }

    const bucket = new Map<string, Uint8Array>()
    const scratch = await mkdtemp(join(tmpdir(), 'mikka-task-archive-test-'))
    t.after(() => rm(scratch, { recursive: true, force: true }))
    let largeKey: string | undefined
    const largeObject = join(scratch, 'bucket-object')
    let refusePut = false
    let refusePart = false, aborted = 0
    let multipart: { id: string; files: string[] } | undefined
    const server = createServer(async (request, response) => {
      const url = new URL(request.url!, 'http://127.0.0.1')
      const path = url.pathname
      if (path === largeKey && url.searchParams.has('uploads')) {
        assert.equal(request.method, 'POST')
        multipart = { id: randomUUID() + '+=/', files: [] }
        response.writeHead(200).end(`<InitiateMultipartUploadResult><UploadId>${multipart.id}</UploadId></InitiateMultipartUploadResult>`)
        return
      }
      if (path === largeKey && url.searchParams.has('uploadId')) {
        const upload = multipart!
        assert.equal(url.searchParams.get('uploadId'), upload.id)
        if (request.method === 'PUT') {
          const number = upload.files.length + 1
          assert.equal(url.searchParams.get('partNumber'), String(number))
          const file = join(scratch, `${upload.id.slice(0, 36)}-part-${number}`)
          await pipeline(request, createWriteStream(file))
          assert.equal((await stat(file)).size, Number(request.headers['content-length']))
          upload.files.push(file)
          if (refusePart && number === 2) { response.writeHead(403).end(); return }
          response.writeHead(200, { etag: `"part-${number}"` }).end()
          return
        }
        if (request.method === 'POST') {
          assert.equal(request.headers['if-none-match'], '*')
          assert.equal(upload.files.length, 3)
          let xml = ''
          for await (const chunk of request) xml += String(chunk)
          assert.equal(xml, `<CompleteMultipartUpload>${upload.files.map((_, index) =>
            `<Part><PartNumber>${index + 1}</PartNumber><ETag>"part-${index + 1}"</ETag></Part>`).join('')}</CompleteMultipartUpload>`)
          const output = await open(largeObject, 'wx')
          try {
            for (const file of upload.files) {
              for await (const chunk of createReadStream(file)) await output.writeFile(chunk)
            }
          } finally { await output.close() }
          response.writeHead(200).end('<CompleteMultipartUploadResult></CompleteMultipartUploadResult>')
        } else {
          assert.equal(request.method, 'DELETE')
          aborted++
          response.writeHead(204).end()
        }
        multipart = undefined
        await Promise.all(upload.files.map(file => rm(file)))
        return
      }
      if (request.method === 'PUT') {
        assert.equal(request.headers['if-none-match'], '*')
        const blocks = []
        for await (const block of request) blocks.push(Buffer.from(block))
        if (refusePut) { response.writeHead(403).end(); return }
        if (bucket.has(path)) { response.writeHead(412).end(); return }
        bucket.set(path, Buffer.concat(blocks))
        response.writeHead(200).end()
      } else if (request.method === 'DELETE') {
        response.writeHead(bucket.delete(path) ? 204 : 404).end()
      } else if (request.method === 'GET') {
        if (path === largeKey) {
          await pipeline(createReadStream(largeObject), response)
          return
        }
        const body = bucket.get(path)
        response.writeHead(body ? 200 : 404).end(body)
      } else response.writeHead(405).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const values = { S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, S3_BUCKET: 'fixture', S3_ACCESS_KEY_ID: 'fixture-access', S3_SECRET_ACCESS_KEY: 'fixture-secret' }
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
    Object.assign(process.env, values)
    t.after(async () => {
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    })

    const ownerId = await seedUser(pool, 'archive-owner')
    const workspaceId = (await seedWorkspace(pool, ownerId, [{ userId: ownerId, role: 'admin' }])).id
    const issueId = await seedIssue(pool, ownerId, workspaceId)
    const agentId = await seedAgent(pool, ownerId)
    const deviceId = randomUUID(), repoId = randomUUID()
    const repositoryKey = 'v2/github.com/acme/task'
    const scope = { ownerId, workspaceId, issueId, repositoryKey }
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind) VALUES ($1,$2,'Archive fixture','cloud')`, [deviceId, ownerId])
    await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl")
      VALUES ($1,$2,$3,$4,'https://github.com/acme/task.git')`, [repoId, deviceId, ownerId, repositoryKey])
    const machine = async (createdAt: string, threadId?: string, selectedIssue = issueId) => {
      const runId = randomUUID(), epoch = 1, operationId = randomUUID(), sandboxId = `archive-${runId}`
      await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","issueId","deviceId","deviceRepoId",status,"createdAt","workspaceId",thread_id)
        VALUES ($1,$2,$3,$4,$5,$6,'succeeded',$7,$8,$9)`, [runId, ownerId, agentId, selectedIssue, deviceId, repoId, createdAt, workspaceId, threadId ?? null])
      await pool.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","issueId","deviceId","repoId","sandboxId","operationId","snapshotId",state)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'fixture','running')`, [runId, workspaceId, ownerId, selectedIssue, deviceId, repoId, sandboxId, operationId])
      return { runId, epoch, operationId, sandboxId }
    }
    const early = await machine('2026-01-01T00:00:00.000001Z')
    const later = await machine('2026-01-01T00:00:00.000002Z')
    const oldSnapshot = snapshot('known old tree'), nextSnapshot = snapshot('next verified tree')
    const save = async (fence: typeof early, archive: ReturnType<typeof snapshot>, opts: { rollback?: boolean; scope?: typeof scope } = {}) => {
      const prepared = await prepareTaskWorkspaceArchive(pool, opts.scope ?? scope, archive.manifest, archive.bytes)
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const saved = await publishTaskWorkspaceArchive(client, opts.scope ?? scope, fence, prepared)
        await client.query(opts.rollback ? 'ROLLBACK' : 'COMMIT')
        return saved
      } catch (error) { await client.query('ROLLBACK'); throw error }
      finally { client.release() }
    }
    let publishedRunId = early.runId
    const loadSmall = async () => {
      const result = await loadTaskWorkspaceArchive(pool, scope, publishedRunId)
      return result && { manifest: result.manifest, bytes: new Uint8Array(await new Response(result.stream).arrayBuffer()) }
    }
    const path = (archive: ReturnType<typeof snapshot>) => `/fixture/${taskWorkspaceArchiveKey(scope, archive.manifest.id)}`
    const expire = async () => pool.query(`UPDATE task_workspace_archive_objects SET "expiresAt"=now()-interval '1 second'`)

    await t.test('scoped keys, exact machine fence, and deterministic retry', async () => {
      assert.match(taskWorkspaceArchiveKey(scope, oldSnapshot.manifest.id), /^task-workspaces\/v1\/[0-9a-f]{64}\/[0-9a-f-]+\.tar\.zst$/)
      assert.equal(await loadTaskWorkspaceArchive(pool, scope, later.runId), null)
      assert.equal(await save({ ...early, operationId: randomUUID() }, oldSnapshot), false)
      assert.equal(await save({ ...early, sandboxId: 'different' }, oldSnapshot), false)
      assert.equal(await save({ ...early, epoch: 2 }, oldSnapshot), false)
      assert.equal(await save(early, oldSnapshot, { scope: { ...scope, repositoryKey: 'v2/github.com/acme/wrong' } }), false)
      assert.equal(await save(early, oldSnapshot), true)
      assert.equal(await save(early, snapshot('known old tree')), true)
      assert.equal(await save(early, { ...oldSnapshot, manifest: { ...oldSnapshot.manifest, id: randomUUID(), headSha: 'b'.repeat(40) } }), false)
      const published = await loadTaskWorkspaceArchive(pool, scope, early.runId)
      assert.deepEqual(published?.source, { runId: early.runId, epoch: early.epoch, operationId: early.operationId })
      await published?.stream.cancel()
      assert.equal(await save(early, snapshot('different payload')), false)
      assert.deepEqual(await loadSmall(), oldSnapshot)
      for (const wrongScope of [
        { ...scope, ownerId: 'other-owner' }, { ...scope, workspaceId: randomUUID() },
        { ...scope, issueId: randomUUID() }, { ...scope, repositoryKey: 'v2/github.com/acme/wrong' },
      ]) assert.equal(await loadTaskWorkspaceArchive(pool, wrongScope, early.runId), null)
      await assert.rejects(save(later, { ...nextSnapshot, manifest: { ...nextSnapshot.manifest, sha256: 'a'.repeat(64) } }), /integrity mismatch/)
    })

    await t.test('a provider failure and an owner transaction rollback preserve the old pointer', async () => {
      refusePut = true
      try { await assert.rejects(save(later, nextSnapshot), /put failed: 403/) } finally { refusePut = false }
      assert.deepEqual(await loadSmall(), oldSnapshot)
      assert.equal(await save(later, nextSnapshot, { rollback: true }), true)
      assert.equal(bucket.has(path(nextSnapshot)), true)
      assert.deepEqual(await loadSmall(), oldSnapshot)
      assert.equal(await save(later, nextSnapshot), true, 'conditional retry reuses the exact object')
      publishedRunId = later.runId
      assert.deepEqual(await loadSmall(), nextSnapshot)
      assert.equal(await save(early, snapshot('stale run remains live')), false)
      await expire()
      while (await sweepDueTaskWorkspaceArchives(pool)) { /* Also reclaim unpublished stale receipts. */ }
      assert.equal(bucket.has(path(oldSnapshot)), false)
      assert.equal(await sweepDueTaskWorkspaceArchives(pool), 0, 'current archive remains reachable past its staging expiry')
    })

    await t.test('pruning a rolled-back upload and detecting a conflicting object at a known ID', async () => {
      const nextFence = { ...later, epoch: 2 }
      await pool.query('UPDATE thread_machines SET epoch=$2 WHERE "runId"=$1', [later.runId, nextFence.epoch])
      const rolledBack = snapshot('rolled back after PUT')
      assert.equal(await save(nextFence, rolledBack, { rollback: true }), true)
      await expire()
      assert.equal(await sweepDueTaskWorkspaceArchives(pool), 1)
      assert.equal(bucket.has(path(rolledBack)), false)
      await assert.rejects(save(nextFence, rolledBack), /retired ID/)
      const collision = snapshot('expected immutable bytes')
      bucket.set(path(collision), Buffer.from('conflicting payload'))
      await assert.rejects(save(nextFence, collision), /mismatch/)
      assert.deepEqual(await loadSmall(), nextSnapshot)
      bucket.set(path(nextSnapshot), Buffer.alloc(nextSnapshot.manifest.size + 1))
      await assert.rejects(loadSmall(), /size mismatch/)
      bucket.set(path(nextSnapshot), nextSnapshot.bytes)
      assert.deepEqual(await loadSmall(), nextSnapshot)
      await pool.query('UPDATE task_workspace_archives SET "headSha"=$1 WHERE "archiveId"=$2', ['b'.repeat(40), nextSnapshot.manifest.id])
      try { await assert.rejects(loadSmall(), /metadata mismatch/) }
      finally { await pool.query('UPDATE task_workspace_archives SET "headSha"=$1 WHERE "archiveId"=$2', [headSha, nextSnapshot.manifest.id]) }
    })

    await t.test('archives and restores an incompressible file larger than 32 MiB by streaming', async () => {
      const exec = promisify(execFile)
      const original = join(scratch, 'file.bin')
      const output = await open(original, 'wx')
      const originalHash = createHash('sha256')
      try {
        for (let index = 0; index < 34 * 4; index++) {
          const chunk = randomBytes(256 * 1024)
          originalHash.update(chunk)
          await output.writeFile(chunk)
        }
      } finally { await output.close() }
      const compressed = join(scratch, 'upload.tar.zst')
      await exec('tar', ['-cf', join(scratch, 'upload.tar'), '-C', scratch, 'file.bin'])
      await pipeline(createReadStream(join(scratch, 'upload.tar')), createZstdCompress(), createWriteStream(compressed))
      const hash = async (file: string) => {
        const digest = createHash('sha256')
        for await (const chunk of createReadStream(file)) digest.update(chunk)
        return digest.digest('hex')
      }
      const manifest = { id: randomUUID(), headSha, size: (await stat(compressed)).size, sha256: await hash(compressed) }
      assert.ok(manifest.size > 32 * 1024 * 1024)
      largeKey = `/fixture/${taskWorkspaceArchiveKey(scope, manifest.id)}`
      const fence = { ...later, epoch: 3 }
      await pool.query('UPDATE thread_machines SET epoch=$2 WHERE "runId"=$1', [fence.runId, fence.epoch])
      const upload = async () => {
        const input = Readable.toWeb(createReadStream(compressed)) as ReadableStream<Uint8Array>
        const prepared = await prepareTaskWorkspaceArchive(pool, scope, manifest, input)
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          assert.equal(await publishTaskWorkspaceArchive(client, scope, fence, prepared), true)
          await client.query('COMMIT')
        } catch (error) { await client.query('ROLLBACK'); throw error }
        finally { client.release() }
      }
      const prior = await loadTaskWorkspaceArchive(pool, scope, later.runId)
      await prior?.stream.cancel()
      refusePart = true
      await assert.rejects(upload(), /multipart part 2 failed: 403/)
      assert.equal(aborted, 1)
      const stillPublished = await loadTaskWorkspaceArchive(pool, scope, later.runId)
      assert.deepEqual(stillPublished?.manifest, prior?.manifest)
      await stillPublished?.stream.cancel()
      refusePart = false
      await upload()
      const restored = await loadTaskWorkspaceArchive(pool, scope, later.runId)
      assert.deepEqual(restored?.manifest, manifest)
      const archivePath = join(scratch, 'restored.tar.zst')
      const restoredFile = await open(archivePath, 'wx')
      try { await restored!.stream.pipeTo(new WritableStream({ async write(chunk) { await restoredFile.writeFile(chunk) } })) }
      finally { await restoredFile.close() }
      await pipeline(createReadStream(archivePath), createZstdDecompress(), createWriteStream(join(scratch, 'restored.tar')))
      const restoreDirectory = join(scratch, 'restored')
      await mkdir(restoreDirectory)
      await exec('tar', ['-xf', join(scratch, 'restored.tar'), '-C', restoreDirectory])
      assert.equal(await hash(join(restoreDirectory, 'file.bin')), originalHash.digest('hex'))
    })
    await t.test('same-task Work Threads retain distinct heads and legacy captures stay exact', async () => {
      const a = randomUUID(), b = randomUUID()
      await pool.query(`INSERT INTO threads (id, workspace_id, owner_id, issue_id)
        VALUES ($1,$3,$4,$5), ($2,$3,$4,$5)`, [a,b,workspaceId,ownerId,issueId])
      const old = await machine('2026-01-02T00:00:00.000001Z')
      const legacy = snapshot('pre-cutover A archive')
      assert.equal(await save(old, legacy), true)
      await pool.query('UPDATE agent_runs SET thread_id=$2 WHERE id=$1', [old.runId, a])
      const sibling = await machine('2026-01-02T00:00:00.000002Z', b)
      const bArchive = snapshot('files only in B')
      assert.equal(await save(sibling, bArchive), true)
      const expectArchive = async (runId: string, expected: ReturnType<typeof snapshot>) => {
        const got = await loadTaskWorkspaceArchive(pool, scope, runId)
        assert.deepEqual(got?.manifest, expected.manifest)
        assert.deepEqual(new Uint8Array(await new Response(got!.stream).arrayBuffer()), expected.bytes)
      }
      await expectArchive(old.runId, legacy)
      await expectArchive(sibling.runId, bArchive)
      assert.equal(await loadTaskWorkspaceArchive(pool, { ...scope, workspaceId: randomUUID() }, sibling.runId), null)

      // Rolling retirement of the old pointer must not interrupt a durable
      // restore. Rename only inside our disposable fixture transaction.
      const cutover = await pool.connect()
      try {
        await cutover.query('BEGIN')
        await cutover.query('ALTER TABLE task_workspace_archives RENAME TO task_workspace_archives_paused')
        const restored = await loadTaskWorkspaceArchive(cutover, scope, sibling.runId)
        assert.deepEqual(restored?.manifest, bArchive.manifest)
        assert.deepEqual(new Uint8Array(await new Response(restored!.stream).arrayBuffer()), bArchive.bytes)
        assert.equal(await loadTaskWorkspaceArchive(cutover, { ...scope, workspaceId: randomUUID() }, sibling.runId), null)
      } finally {
        try { await cutover.query('ROLLBACK') } finally { cutover.release() }
      }
      await expectArchive(old.runId, legacy)

      const aFirst = await machine('2026-01-02T00:00:00.000003Z', a)
      const aNext = await machine('2026-01-02T00:00:00.000005Z', a)
      const aFirstBytes = snapshot('first durable A files'), aNextBytes = snapshot('replacement A files')
      assert.equal(await save(aFirst, aFirstBytes), true)
      const rolling = await machine('2026-01-02T00:00:00.000004Z')
      const rollingBytes = snapshot('later A capture from the Task-only writer')
      assert.equal(await save(rolling, rollingBytes), true)
      await pool.query('UPDATE agent_runs SET thread_id=$2 WHERE id=$1', [rolling.runId, a])
      await expectArchive(rolling.runId, rollingBytes)
      const uncaptured = await machine('2026-01-02T00:00:00.000004Z', a)
      assert.equal(await loadTaskWorkspaceArchive(pool, scope, uncaptured.runId), null,
        'another head even from A is never substituted for the selected source Run')
      assert.equal(await save(aNext, aNextBytes), true)
      assert.equal(await save(aFirst, snapshot('stale A cannot replace the newest A')), false)
      await expectArchive(aNext.runId, aNextBytes)
      await expectArchive(sibling.runId, bArchive)
      const active = await pool.query(`SELECT id FROM task_workspace_archive_objects
        WHERE "headThreadId" IN ($1,$2) AND "expiresAt"='infinity'`, [a,b])
      assert.deepEqual(new Set(active.rows.map(row => row.id)), new Set([aNextBytes.manifest.id, bArchive.manifest.id]),
        'the old pruner also cannot see current durable heads as expired')
      await pool.query(`UPDATE task_workspace_archive_objects SET "expiresAt"=now()-interval '1 second' WHERE id=$1`, [aFirstBytes.manifest.id])
      while (await sweepDueTaskWorkspaceArchives(pool)) { /* Reclaim superseded or abandoned objects only. */ }
      assert.equal(bucket.has(path(aFirstBytes)), false)
      await expectArchive(aNext.runId, aNextBytes)
      await expectArchive(sibling.runId, bArchive)
    })
    await t.test('a Work Thread keeps its published archive after its optional Task is removed', async () => {
      const threadId = randomUUID()
      const task = await seedIssue(pool, ownerId, workspaceId)
      const selected = { ...scope, issueId: task }
      await pool.query('INSERT INTO threads (id, workspace_id, owner_id, issue_id) VALUES ($1,$2,$3,$4)', [threadId, workspaceId, ownerId, task])
      const current = await machine('2026-02-01T00:00:00.000001Z', threadId, task)
      const kept = snapshot('retained Work Thread workspace')
      const staged = snapshot('expired unpublished workspace')
      const key = (value: ReturnType<typeof snapshot>) => `/fixture/${taskWorkspaceArchiveKey(selected, value.manifest.id)}`
      assert.equal(await save(current, kept, { scope: selected }), true)
      await prepareTaskWorkspaceArchive(pool, selected, staged.manifest, staged.bytes)
      await pool.query(`UPDATE task_workspace_archive_objects SET "expiresAt"='2000-01-01T00:00:00Z' WHERE id=$1`, [staged.manifest.id])

      const legacyTask = await seedIssue(pool, ownerId, workspaceId)
      const legacyScope = { ...scope, issueId: legacyTask }
      const legacy = await machine('2026-02-01T00:00:00.000002Z', undefined, legacyTask)
      const legacyBytes = snapshot('still-owned legacy workspace')
      assert.equal(await save(legacy, legacyBytes, { scope: legacyScope }), true)

      // A03 exercises the relational deletion using only synthetic rows in this disposable DB.
      assert.equal((await pool.query('DELETE FROM issues WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3', [task, ownerId, workspaceId])).rowCount, 1)
      const { rows: [witness] } = await pool.query(`SELECT t.owner_id AS owner, t.issue_id AS "threadTask", r."issueId" AS "runTask",
        o."headIssueId" AS "headTask", o."headThreadId" AS "headThread", o."expiresAt"::text AS expiry
        FROM task_workspace_archive_objects o JOIN threads t ON t.id=o."headThreadId"
        JOIN agent_runs r ON r.id=o."headRunId" AND r.thread_id=t.id WHERE o.id=$1`, [kept.manifest.id])
      assert.deepEqual(witness, { owner: ownerId, threadTask: null, runTask: null, headTask: null, headThread: threadId, expiry: 'infinity' })

      const sweep = async () => {
        let removed = 0
        while (removed < 24) {
          const batch = await sweepDueTaskWorkspaceArchives(pool)
          if (batch === 0) return
          removed += batch
        }
        assert.fail('disposable archive sweep did not reach a stable result')
      }
      await sweep()
      assert.equal(bucket.has(key(kept)), true, 'removing the optional Task must not delete the live Thread archive')
      assert.equal(bucket.has(key(staged)), false, 'an expired unpublished object is still reclaimed')
      const prior = await loadTaskWorkspaceArchive(pool, legacyScope, legacy.runId)
      assert.deepEqual(prior?.manifest, legacyBytes.manifest)
      assert.deepEqual(new Uint8Array(await new Response(prior!.stream).arrayBuffer()), legacyBytes.bytes)

      // If a custody row is being updated, defer rather than treating its old
      // null owner as final. This fixture restores only the same existing owner.
      await pool.query('UPDATE threads SET owner_id=NULL WHERE id=$1', [threadId])
      const competing = new Pool({ connectionString: target.href, max: 1, connectionTimeoutMillis: 2_000 })
      const client = await competing.connect()
      try {
        await client.query('BEGIN')
        await client.query('UPDATE threads SET owner_id=$2 WHERE id=$1', [threadId, ownerId])
        await sweep()
        assert.equal(bucket.has(key(kept)), true, 'a concurrently changing custody row is not an orphan')
        await client.query('COMMIT')
      } finally {
        try { await client.query('ROLLBACK') } finally { client.release(); await competing.end() }
      }
      await sweep()
      assert.equal(bucket.has(key(kept)), true)
      assert.equal((await pool.query('DELETE FROM threads WHERE id=$1 AND owner_id=$2 AND workspace_id=$3', [threadId, ownerId, workspaceId])).rowCount, 1)
      await sweep()
      assert.equal(bucket.has(key(kept)), false, 'without a Thread or legacy owner the orphan is reclaimable')
      assert.equal((await pool.query('SELECT "deletedAt" IS NOT NULL AS deleted FROM task_workspace_archive_objects WHERE id=$1', [kept.manifest.id])).rows[0]?.deleted, true)
    })
  } finally {
    await dropTestDatabase(admin, database, pool)
  }
})

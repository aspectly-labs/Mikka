import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Pool } from 'pg'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { measured } from '../../tests/helpers/read-metrics'
import { applyDriveWrite, readDriveHistory, readDriveVersion, restoreDriveVersion, type DriveActor } from './store'
import { createDriveVolume, listDriveVolumes, readDriveVolume } from './volumes'
import { manifestCanonicalText, type DriveManifestEntry } from './contract'

/**
 * The Drive CAS against a real PostgreSQL, in a schema of its own.
 * Exercise the volume lock, unique indexes and rollback with real receipts.
 * CI runs it through `scripts/run-db-tests.mjs` against its ephemeral PG17.
 */

const url = process.env.E2E_DATABASE_URL
const usable = Boolean(url) && disposableDatabase(process.env, url!)
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const actor: DriveActor = { ownerId: 'drive-owner', authorName: 'Drive Fixture' }

/**
 * The real DDL, taken from the migrations that ship these tables.
 *
 * Re-typing the columns here would let a CHECK constraint drift out of the test:
 * a mode outside {420,493} or a restore without its source would still pass. So
 * the statements are read from `drizzle/` itself, keeping every constraint, and
 * only the account-deletion triggers are dropped (they name a function that
 * lives in another schema and has nothing to do with these behaviours).
 */
function migrationDDL(): string[] {
  const statements: string[] = []
  for (const file of ['20261111000100_drive_volume.sql', '20261111000200_drive_cas_write.sql', '20261114152243_archive_personal_drive_volumes.sql']) {
    const sql = readFileSync(new URL(`../../drizzle/${file}`, import.meta.url), 'utf8')
    for (const raw of sql.split(/;\s*\n/)) {
      // Drop comment lines first: a CREATE TABLE is usually preceded by a note
      // explaining it, and matching on the raw text would skip the statement.
      const text = raw.split('\n').filter(line => !line.trimStart().startsWith('--')).join('\n').trim()
      // The account-deletion triggers name a function from another schema and
      // say nothing about these behaviours.
      if (!text || /^(DO|DROP TRIGGER|CREATE TRIGGER|CREATE OR REPLACE FUNCTION)/i.test(text)) continue
      statements.push(text)
    }
  }
  return statements
}

/** Every row of the volume, for a before/after comparison. */
async function snapshot(pool: Pool, volumeId: string, entries: 'all' | 'count' = 'all') {
  const q = async (sql: string) => (await pool.query(sql, [volumeId])).rows
  return {
    volume: await q('SELECT "headVersionId","headDigest","entryCount","totalBytes" FROM drive_volumes WHERE id=$1'),
    entries: entries === 'count'
      ? await q('SELECT count(*)::int AS count FROM drive_volume_entries WHERE "volumeId"=$1')
      : await q('SELECT path,mode,"sizeBytes",sha256 FROM drive_volume_entries WHERE "volumeId"=$1 ORDER BY path'),
    versions: await q('SELECT id,seq,kind,digest,"fileCount" FROM drive_volume_versions WHERE "volumeId"=$1 ORDER BY seq'),
    mutations: await q('SELECT "mutationId","versionId" FROM drive_mutations WHERE "volumeId"=$1 ORDER BY "mutationId"'),
  }
}

test('Drive CAS on PG17: conflicts refuse with zero side effects, replays land once', { skip: !usable, timeout: 120_000 }, async t => {
  const schema = `drive_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: url!, max: 1 })
  await admin.query(`CREATE SCHEMA "${schema}"`)
  t.after(async () => { await admin.query(`DROP SCHEMA "${schema}" CASCADE`).catch(() => {}); await admin.end() })
  const pool = new Pool({ connectionString: url!, max: 6, options: `-c search_path=${schema}` })
  t.after(async () => { await pool.end() })
  for (const sql of migrationDDL()) await pool.query(sql)

  // Bytes a `put` may reference. The store takes the size from here, never from the client.
  const blobB = 'seven!!', blobC = 'seven??', foreignBlob = 'private'
  // Each digest gets its own key: the unique index on storageKey is what stops
  // two different blobs from sharing (and then deleting) one object.
  for (const [ownerId, content] of [[actor.ownerId, blobB], [actor.ownerId, blobC], ['someone', foreignBlob]]) {
    const digest = sha256(content)
    await pool.query(`INSERT INTO drive_blobs ("ownerId",sha256,"sizeBytes","storageKey") VALUES ($1,$2,$3,$4)`,
      [ownerId, digest, content.length, `drive/fixture/${digest}`])
  }

  const volume = await createDriveVolume(pool as never, actor, { driveScope: 'user', scopeId: 'drive-owner', name: 'notes' }, sha256)
  assert.match(volume.id, /^vol_[0-9A-HJKMNP-TV-Z]{26}$/)
  assert.equal(volume.entryCount, 0)
  // A new volume has a real head: the empty tree's digest, with version 1 naming it.
  assert.equal(volume.headDigest, sha256(''))
  await assert.rejects(() => createDriveVolume(pool as never, actor, { driveScope: 'user', scopeId: 'drive-owner', name: 'notes' }, sha256),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'drive_volume_exists')

  const put = (path: string, content = blobB, mode: 0o644 | 0o755 = 0o644) =>
    ({ op: 'put' as const, path, mode, sha256: sha256(content), sizeBytes: content.length })
  const scope = { ownerId: actor.ownerId, volumeId: volume.id, driveScope: volume.driveScope }
  const file = put('a.txt')
  const initial = { expectedDigest: volume.headDigest, mutationId: 'mut_first_0001', changes: [file] }
  const author = { ...actor, threadId: 'MIKK-4', threadTitle: 'Drive', authorName: 'Alex' }
  const first = await applyDriveWrite(pool, scope, author, initial)
  assert.equal(first.replayed, false)
  assert.equal(first.seq, 2)
  assert.equal(first.entryCount, 1)
  assert.equal(first.totalBytes, blobB.length)

  const head = await readDriveVolume(pool, actor, volume.id)
  assert.equal(head.headDigest, first.headDigest)

  const before = await snapshot(pool, volume.id)
  await assert.rejects(applyDriveWrite(pool, scope, actor, {
    expectedDigest: sha256('stale'), mutationId: 'mut_stale_0001', changes: [put('a.txt', blobC)],
  }), {
    code: 'drive_version_conflict', status: 409,
    detail: { headDigest: first.headDigest, headVersionId: first.headVersionId, paths: ['a.txt'] },
  })

  // Neither the volume nor a matching receipt is visible outside its owner and scope.
  const unscoped = { ownerId: actor.ownerId, volumeId: volume.id }
  // @ts-expect-error A write requires the volume's scope even when replaying a receipt.
  await assert.rejects(applyDriveWrite(pool, unscoped, actor, initial), { code: 'drive_not_found', status: 404 })
  for (const target of [
    { ...scope, ownerId: 'someone' },
    { ...scope, driveScope: 'project' },
    { ...scope, volumeId: 'vol_01ARZ3NDEKTSV4RRFFQ69G5FAV' },
  ] as const) {
    await assert.rejects(applyDriveWrite(pool, target, actor, initial), { code: 'drive_not_found', status: 404 })
  }
  for (const [change, code] of [
    [put('missing', 'unknown'), 'drive_blob_unknown'],
    [put('foreign', foreignBlob), 'drive_blob_unknown'],
    [{ ...file, sizeBytes: 99 }, 'drive_blob_size_mismatch'],
  ] as const) {
    await assert.rejects(applyDriveWrite(pool, scope, actor, {
      expectedDigest: first.headDigest, mutationId: randomUUID(), changes: [change],
    }), { code, status: 422 })
  }
  for (const patch of [
    { expectedDigest: first.headDigest },
    { changes: [{ ...file, path: 'other.txt' }] },
    { changes: [{ ...file, mode: 0o755 }] },
    { changes: [{ ...file, sizeBytes: 99 }] },
    { changes: [{ ...file, sha256: sha256(blobC) }] },
    { changes: [{ op: 'delete', path: file.path }] },
  ] as const) {
    await assert.rejects(applyDriveWrite(pool, scope, actor, { ...initial, ...patch }),
      { code: 'drive_replay_mismatch', status: 409 })
  }
  assert.deepEqual(await snapshot(pool, volume.id), before, 'a refused write leaves no row behind')

  // Ten concurrent identical writes: one version, one receipt, one tree.
  const write = { expectedDigest: first.headDigest, mutationId: 'mut_race_00001', changes: [put('b.txt', blobC)] }
  const results = await Promise.all(Array.from({ length: 10 }, () => applyDriveWrite(pool, scope, actor, write)))
  assert.equal(results.filter(result => !result.replayed).length, 1, 'exactly one applied')
  assert.equal(new Set(results.map(result => result.headVersionId)).size, 1, 'all agree on the version')
  assert.deepEqual(await applyDriveWrite(pool, scope, author, initial), { ...first, replayed: true })

  const afterRace = await snapshot(pool, volume.id)
  assert.equal(afterRace.versions.length, 3, 'seed + first + race')
  assert.equal(afterRace.mutations.length, 2)
  assert.deepEqual(afterRace.entries.map((e: { path: string }) => e.path), ['a.txt', 'b.txt'])

  // The head digest equals the digest of the entries the tree really holds.
  const entries = afterRace.entries as DriveManifestEntry[]
  assert.equal(afterRace.volume[0].headDigest, sha256(manifestCanonicalText(entries)))
  assert.equal(afterRace.volume[0].entryCount, 2)

  // A restore brings an earlier version back as a NEW version: history grows,
  // and the version it replaced is still readable (ALE-35).
  let historyReads = 0
  const { value: history } = await measured(() => readDriveHistory(pool as never, actor, volume.id), statement => {
    if (/\bSELECT\b.*\bFROM\s+drive_volumes\b/is.test(statement)) historyReads++
  })
  assert.equal(historyReads, 1, 'the owner decision and ordered immutable history share one database statement')
  assert.equal(history[0]!.threadId, null, 'the fixture wrote without a thread')
  assert.equal(history[0]!.authorName, actor.authorName)
  assert.equal(history[1]!.threadId, author.threadId)
  assert.equal(history[1]!.threadTitle, author.threadTitle)
  assert.equal(history[1]!.authorName, author.authorName)
  const seedVersion = history.at(-1)!
  const expectedHead = afterRace.volume[0].headDigest as string
  const restored = await restoreDriveVersion(pool, scope, actor,
    { versionId: seedVersion.id, expectedDigest: expectedHead, mutationId: 'mut_restore_01' })
  assert.equal(restored.replayed, false)
  const afterRestore = await snapshot(pool, volume.id)
  assert.equal(afterRestore.versions.length, afterRace.versions.length + 1, 'a restore adds a version')
  assert.deepEqual(afterRestore.entries, [], 'the seed tree was empty')
  assert.equal(afterRestore.volume[0].headDigest, seedVersion.digest)
  // The version it replaced is untouched: nothing was rolled back or deleted.
  const replaced = await readDriveVersion(pool as never, actor, volume.id, (history[0]!).id)
  assert.equal(replaced.manifest.length, 2)
  const restoreVersion = await readDriveVersion(pool as never, actor, volume.id, restored.headVersionId)
  assert.equal(restoreVersion.kind, 'restore')
  assert.equal(restoreVersion.restoredFromVersionId, seedVersion.id)

  await t.test('write and restore share the volume receipt namespace without confusing their payloads', async () => {
    const receipt = { versionId: seedVersion.id, expectedDigest: expectedHead, mutationId: 'mut_restore_01' }
    assert.deepEqual(await restoreDriveVersion(pool, scope, actor, receipt), { ...restored, replayed: true })
    await assert.rejects(restoreDriveVersion(pool, scope, actor, { ...receipt, expectedDigest: restored.headDigest }),
      { code: 'drive_replay_mismatch', status: 409 })
    await assert.rejects(applyDriveWrite(pool, scope, actor, {
      expectedDigest: restored.headDigest, mutationId: receipt.mutationId, changes: [put('not-a-restore')],
    }), { code: 'drive_replay_mismatch', status: 409 })
    assert.deepEqual(await snapshot(pool, volume.id), afterRestore)
  })

  // A second volume with the same name in another scope is allowed, and one of
  // another owner is never listed.
  const workspaceId = randomUUID()
  const project = await createDriveVolume(pool as never, actor, { driveScope: 'project', scopeId: 'proj-1', workspaceId, name: 'notes' }, sha256)
  assert.equal((await readDriveVolume(pool as never, actor, project.id)).id, project.id)
  await assert.rejects(() => readDriveVolume(pool as never, { ownerId: actor.ownerId, workspaceId }, project.id),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'drive_not_found')
  assert.equal((await listDriveVolumes(pool, actor, { driveScope: 'user', scopeId: 'drive-owner' }, { limit: 1 })).length, 1)
  assert.equal((await listDriveVolumes(pool, { ownerId: 'someone-else' }, { driveScope: 'project', scopeId: 'proj-1', workspaceId }, { limit: 1 })).length, 0)
  await assert.rejects(() => readDriveVolume(pool as never, { ownerId: 'someone' }, project.id),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'drive_not_found')

  await assert.rejects(restoreDriveVersion(pool, scope, actor, {
    versionId: project.headVersionId, expectedDigest: restored.headDigest, mutationId: 'mut_restore_other',
  }), { code: 'drive_not_found', status: 404 })
  assert.deepEqual(await snapshot(pool, volume.id), afterRestore)

  await t.test('a stale restore names only added, changed and removed paths', async () => {
    const source = await applyDriveWrite(pool, scope, actor, {
      expectedDigest: restored.headDigest, mutationId: 'mut_source',
      changes: [put('kept'), put('changed-bytes'), put('changed-mode', blobB, 0o755), put('removed')],
    })
    let treeReads = 0
    const { value: current } = await measured(() => applyDriveWrite(pool, scope, actor, {
      expectedDigest: source.headDigest, mutationId: 'mut_edit',
      changes: [put('changed-bytes', blobC), put('changed-mode'), put('added'), { op: 'delete', path: 'removed' }],
    }), sql => {
      if (/\bSELECT\b.*\bFROM\s+drive_volume_entries\b/is.test(sql)) treeReads++
    })
    assert.equal(treeReads, 1, 'one locked tree read supplies both CAS validation and the committed entry diff')
    const before = await snapshot(pool, volume.id)
    await assert.rejects(restoreDriveVersion(pool, scope, actor, {
      versionId: source.headVersionId, expectedDigest: source.headDigest, mutationId: 'mut_restore_stale',
    }), {
      code: 'drive_version_conflict', status: 409,
      detail: { headDigest: current.headDigest, headVersionId: current.headVersionId,
        paths: ['added', 'changed-bytes', 'changed-mode', 'removed'] },
    })
    assert.deepEqual(await snapshot(pool, volume.id), before)
  })

  await t.test('a malformed stored manifest cannot be restored', async () => {
    await pool.query(`UPDATE drive_volume_versions SET manifest=jsonb_set(manifest, '{0,path}', '"../escape"') WHERE id=$1`,
      [first.headVersionId])
    const before = await snapshot(pool, volume.id)
    await assert.rejects(restoreDriveVersion(pool, scope, actor, {
      versionId: first.headVersionId, expectedDigest: before.volume[0].headDigest, mutationId: 'mut_restore_invalid',
    }), { code: 'drive_manifest_invalid', status: 422 })
    assert.deepEqual(await snapshot(pool, volume.id), before)
  })

  await t.test('the 100,000th entry fits and the next leaves the volume unchanged', async () => {
    const full = await createDriveVolume(pool, actor, { driveScope: 'user', scopeId: actor.ownerId, name: 'full' }, sha256)
    const target = { ...scope, volumeId: full.id }
    await pool.query(`INSERT INTO drive_volume_entries ("volumeId","ownerId",path,mode,"sizeBytes",sha256)
      SELECT $1,$2,'f'||n,420,$3,$4 FROM generate_series(1,99999) AS n`,
      [full.id, actor.ownerId, file.sizeBytes, file.sha256])
    const atLimit = await applyDriveWrite(pool, target, actor, {
      expectedDigest: full.headDigest, mutationId: 'mut_at_limit', changes: [put('last')],
    })
    assert.equal(atLimit.entryCount, 100_000)
    const before = await snapshot(pool, full.id, 'count')
    assert.equal(before.entries[0].count, 100_000)
    await assert.rejects(applyDriveWrite(pool, target, actor, {
      expectedDigest: atLimit.headDigest, mutationId: 'mut_over_limit', changes: [put('extra')],
    }), { code: 'drive_limit_exceeded', status: 413 })
    assert.deepEqual(await snapshot(pool, full.id, 'count'), before)
  })
})

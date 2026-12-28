// Portable account files, migrated to the streaming export seam (G08-001/G10-002):
// rows enumerate only through the tenant-authorized generator, byte fidelity,
// integrity, ownership TOCTOU, revocation and cancellation assertions unchanged.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync, gzipSync } from 'node:zlib'
import test, { mock } from 'node:test'
import { Pool, type PoolClient } from 'pg'
import { dbUrl, seedAgent, seedPersonalWorkspace, seedRun, seedUser } from '../../tests/support/workspace-admin-db'

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

test('portable account files preserve owned bytes/versions and abort missing, altered, revoked or cancelled exports', { skip: !dbUrl, timeout: 30000 }, async t => {
  const database = new Pool({ connectionString: dbUrl, max: 4 })
  const owner = await seedUser(database, 'portable-owner'), peer = await seedUser(database, 'portable-peer')
  const ownerPersonal = await seedPersonalWorkspace(database, owner)
  const peerPersonal = await seedPersonalWorkspace(database, peer)
  const ownerAgent = await seedAgent(database, owner), peerAgent = await seedAgent(database, peer)
  const ownerRun = await seedRun(database, { userId: owner, agentId: ownerAgent }), peerRun = await seedRun(database, { userId: peer, agentId: peerAgent })
  const objects = new Map<string, Buffer>(), fetched: string[] = []
  const versions = new Map<string, string>()
  const server = createServer((request, response) => {
    const key = request.url!.slice(1), bytes = objects.get(key)
    fetched.push(key)
    if (!bytes) { response.writeHead(404).end(); return }
    if (versions.has(key) && request.headers['if-match'] !== versions.get(key)) {
      response.writeHead(412).end()
      return
    }
    response.writeHead(200)
    // Deliberately split byte triples; the export must preserve binary base64 across chunk boundaries.
    for (let offset = 0; offset < bytes.length; offset += 65531) response.write(bytes.subarray(offset, offset + 65531))
    response.end()
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address === 'object')
  mock.module('../artifacts/storage.ts', { namedExports: { getArtifactObjectStream: async (key: string, signal: AbortSignal, _area?: string, etag?: string) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/${key}`, { signal, ...(etag ? { headers: { 'if-match': etag } } : {}) })
    if (!response.ok || !response.body) throw Error('Object fixture unavailable')
    return response.body
  } } })
  const { streamExportFiles } = await import('./export-files')
  const { scopedAccountExportFileRows, startExportAuthorization } = await import('../tenant-data/export-readers')
  const { createTenantScope } = await import('../tenant-scope')
  const { claimExport, isExportCurrent, releaseExport, reserveExport, streamAccountExport } = await import('./export')
  const { pool } = await import('../db')
  const { workspacePool } = await import('../workspace-db')
  const artifactIds: string[] = []
  t.after(async () => {
    await database.query('DELETE FROM artifacts WHERE "userId" LIKE $1', ['portable-%'])
    await database.query('DELETE FROM agent_runs WHERE "userId" LIKE $1', ['portable-%'])
    await database.query('DELETE FROM agents WHERE id=ANY($1::uuid[])', [[ownerAgent, peerAgent]])
    await database.query('DELETE FROM mikka_workspace_members WHERE "userId" LIKE $1', ['portable-%'])
    await database.query('DELETE FROM mikka_workspaces WHERE "userId" LIKE $1', ['portable-%'])
    await database.query('DELETE FROM "user" WHERE id LIKE $1', ['portable-%'])
    await Promise.all([database.end(), pool.end(), workspacePool.end()])
    server.closeAllConnections(); server.close()
  })

  // Drive the files generator directly: contents parse as one JSON array, the
  // generator return value is the manifest the full export serializes.
  type Manifest = { complete: boolean; files: number; exported: number; unavailable: number; bytes: number }
  async function collectFiles(userId: string, options: { assertCurrent?: () => Promise<void>; signal?: AbortSignal; onChunk?: (chunk: Uint8Array) => void } = {}) {
    const scope = createTenantScope({ id: userId }, 'account-export')
    const signal = options.signal ?? new AbortController().signal
    const authorization = await startExportAuthorization(scope, database, options.assertCurrent ?? (async () => {}), signal, assert.fail)
    const generator = streamExportFiles(authorization, signal)
    const parts: Uint8Array[] = []
    for (;;) {
      const next = await generator.next()
      if (next.done) {
        const text = Buffer.concat(parts.map(part => Buffer.from(part))).toString('utf8')
        return { files: JSON.parse(`[${text}]`) as Array<Record<string, unknown>>, manifest: next.value as Manifest }
      }
      options.onChunk?.(next.value)
      parts.push(next.value)
    }
  }
  await t.test('stream rechecks preserve the download timestamp and row version until the grant expires or is removed', async () => {
    const start = new Date()
    const grant = await reserveExport(owner, start)
    assert.ok(grant.ok)
    assert.equal((await claimExport(owner, grant.token)).status, 'claimed')
    const readReceipt = async () => (await database.query('SELECT "downloadedAt", xmin::text AS revision FROM account_data_exports WHERE id=$1', [grant.id])).rows[0]
    const receipt = await readReceipt()
    const later = new Date(start.getTime() + 1_000)
    assert.ok(await isExportCurrent(owner, grant.token, later))
    assert.ok(await isExportCurrent(owner, grant.token, later))
    assert.equal(await isExportCurrent(peer, grant.token, later), false)
    assert.equal(await isExportCurrent(owner, grant.token, grant.expiresAt), false)
    assert.deepEqual(await readReceipt(), receipt)
    await releaseExport(owner, grant.id)
    assert.equal(await isExportCurrent(owner, grant.token, later), false)
  })
  await t.test('disconnect closes immediately and holds admission until the pending export pull drains', async () => {
    const user = await seedUser(database, 'portable-drain')
    await seedPersonalWorkspace(database, user)
    const first = await reserveExport(user, new Date(Date.now() - 61 * 60_000))
    const second = await reserveExport(user)
    assert.ok(first.ok && second.ok)
    const attempts = await Promise.all([claimExport(user, first.token), claimExport(user, second.token)])
    assert.deepEqual(attempts.map(attempt => attempt.status).sort(), ['busy', 'claimed'])
    const winner = attempts[0]!.status === 'claimed' ? 0 : 1
    const [grant, alternate] = winner === 0 ? [first, second] : [second, first]
    const claim = attempts[winner]!
    assert.equal(claim.status, 'claimed')
    const request = new AbortController()
    let entered!: () => void
    let finishAuthorize!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const pendingAuthorization = new Promise<void>(resolve => { finishAuthorize = resolve })
    const reader = streamAccountExport(createTenantScope({ id: user }, 'account-export'), new Date(), {
      database,
      signal: request.signal,
      transfer: claim.transfer,
      assertCurrent: async () => { entered(); await pendingAuthorization },
    }).getReader()
    const pending = reader.read()
    void pending.catch(() => {}) // A rejection may arrive during the independent database check.
    try {
      await started
      request.abort()
      await delay(150)
      const competing = await Promise.all([claimExport(user, grant.token), claimExport(user, alternate.token)])
      for (const attempt of competing) if (attempt.status === 'claimed') attempt.transfer.release()
      assert.deepEqual(competing.map(attempt => attempt.status), ['busy', 'busy'])
      await assert.rejects(Promise.race([pending, delay(1000, undefined, { ref: false })]), { name: 'AbortError' })
      finishAuthorize()
      let retry = await claimExport(user, grant.token)
      for (let attempt = 0; retry.status === 'busy' && attempt < 20; attempt++) {
        await delay(25)
        retry = await claimExport(user, grant.token)
      }
      assert.equal(retry.status, 'claimed')
      retry.transfer.release()
    } finally {
      finishAuthorize()
      await pending.catch(() => {})
      reader.releaseLock()
      await Promise.all([releaseExport(user, grant.id), releaseExport(user, alternate.id)])
    }
  })
  async function artifact(userId: string, personal: string, versions: Buffer[], remote = false) {
    const id = randomUUID(); artifactIds.push(id)
    await database.query(`INSERT INTO artifacts(id,"userId","workspaceId",kind,title,"latestVersion") VALUES($1,$2,$3,'markdown','Portable document',$4)`, [id, userId, personal, versions.length])
    const versionIds = []
    for (let index = 0; index < versions.length; index++) {
      const versionId = randomUUID(), key = `owned-object-${versionId}`, bytes = versions[index]
      objects.set(key, bytes); versionIds.push(versionId)
      await database.query(`INSERT INTO artifact_versions(id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName") VALUES($1,$2,$3,$4,$5,$6,$7,'Fixture')`, [versionId, id, index + 1, key, remote ? null : bytes.toString('utf8'), hash(bytes), bytes.length])
    }
    return { id, versionIds }
  }

  const repo = mkdtempSync(join(tmpdir(), 'mikka-export-checkpoint-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', repo, ...args])
  git('init', '--quiet', '--template=')
  writeFileSync(join(repo, 'file'), 'original source\n')
  git('add', 'file')
  git('-c', 'user.name=Export fixture', '-c', 'user.email=export@example.invalid', 'commit', '--quiet', '-m', 'checkpoint base')
  const baseCommit = git('rev-parse', 'HEAD').toString().trim()
  const source = 'owned source — 原文\n'
  writeFileSync(join(repo, 'file'), source)
  const first = Buffer.from('first version — 原文'), second = Buffer.from('second version 😀\n'), patch = gzipSync(git('diff', '--binary', baseCommit))
  const takenAt = new Date('2026-10-31T12:00:00.000Z'), updatedAt = new Date('2026-10-31T12:00:30.000Z')
  const own = await artifact(owner, ownerPersonal, [first, second], true)
  const foreign = await artifact(peer, peerPersonal, [Buffer.from('peer private file')], true)
  const captureId = randomUUID(), capture = Buffer.from([0, 1, 2, 253, 254, 255, 7])
  const captureKey = `capture-object-${captureId}`; objects.set(captureKey, capture)
  await database.query(`INSERT INTO run_captures(id,"userId","runId",kind,"contentType",source,status,title,"storageKey",sha256,size) VALUES($1,$2,$3,'image','image/png','local','ready','Owned capture',$4,$5,$6)`, [captureId, owner, ownerRun, captureKey, hash(capture), capture.length])
  await database.query('INSERT INTO run_checkpoints("runId","userId","baseCommit",patch,files,"takenAt","updatedAt") VALUES($1,$2,$3,$4,1,$5,$6)', [ownerRun, owner, baseCommit, patch, takenAt, updatedAt])
  await database.query('INSERT INTO run_checkpoints("runId","userId","baseCommit",patch,files,"takenAt") VALUES($1,$2,$3,$4,1,now())', [peerRun, peer, 'b'.repeat(40), gzipSync('peer private checkpoint')])
  const emptyRun = await seedRun(database, { userId: owner, agentId: ownerAgent })
  await database.query(`INSERT INTO run_messages (id,"runId","userId",text,"createdAt") VALUES
    (gen_random_uuid(),$1,$3,'second','2026-01-01T00:01Z'), (gen_random_uuid(),$1,$3,'first','2026-01-01T00:00Z'),
    (gen_random_uuid(),$2,$4,'peer','2026-01-01T00:00Z')`, [ownerRun, peerRun, owner, peer])

  // Observe the actual transactions for a complete export, including nested messages and file state.
  const observe = (source: Pool) => {
    const reads: string[][] = []
    const acquire = (client: PoolClient) => {
      const trace = t.mock.method(client, 'query')
      const release = (_error: Error, returned: PoolClient) => {
        if (returned !== client) return
        source.off('release', release)
        reads.push(trace.mock.calls.map(call => call.arguments[0]))
        trace.mock.restore()
      }
      source.on('release', release)
    }
    source.on('acquire', acquire)
    return () => { source.off('acquire', acquire); return reads }
  }
  const appReads = observe(database), workspaceReads = observe(workspacePool)
  let released = 0
  const exportOptions = {
    database, signal: new AbortController().signal, assertCurrent: async () => {},
    transfer: { assertFresh() {}, async renewIfDue() {}, release() { released++ } },
  }
  const data = JSON.parse(await new Response(streamAccountExport(createTenantScope({ id: owner }, 'account-export'), new Date(), exportOptions)).text())
  const app = appReads(), workspace = workspaceReads().filter(read => read.some(query => /"joinedAt"/i.test(query)))
  assert.equal(workspace.length, 1)
  assert.ok(app.some(read => read.some(query => /artifact_versions/i.test(query))))
  for (const read of [...app, ...workspace]) {
    assert.match(read[0], /^BEGIN .*READ ONLY$/i)
    assert.match(read[1], /statement_timeout/i)
    assert.equal(read.at(-1), 'COMMIT')
  }
  assert.equal(released, 1)
  assert.equal(data.format, 'mikka-account-export')
  assert.equal(data.version, 1)
  assert.equal(data.profile.id, owner)
  assert.equal(data.fileManifest.complete, true)
  assert.equal(data.fileManifest.exported, 4)
  assert.equal(data.files.find((row: { id: string }) => row.id === own.versionIds[0]).content, first.toString('base64'))
  const thread = (id: string) => data.threads.find((row: { id?: string }) => row.id === id)
  assert.deepEqual(thread(ownerRun)?.messages.map((row: { text: string }) => row.text), ['first', 'second'])
  assert.deepEqual(thread(emptyRun)?.messages, [])
  assert.equal(thread(peerRun), undefined)

  await t.test('exports a copied attachment with a fresh SHA-256 after checking the stored object version', async () => {
    const id = randomUUID()
    const version = 'aabbccdd'.repeat(4)
    const key = `chat-files/${owner}/${id}/etag-${version}`
    const bytes = Buffer.from([0, 1, 2, 253, 254, 255, 7])
    const etag = `"${version}"`
    objects.set(key, bytes)
    versions.set(key, etag)
    await database.query(`INSERT INTO chat_attachments(id,"userId","runId",name,"mediaType",size,state,"storageKey","usedAt")
      VALUES($1,$2,$3,'archive.zip','application/zip',$4,'ready',$5,now())`, [id, owner, ownerRun, bytes.length, key])
    try {
      const { files } = await collectFiles(owner)
      const attachment = files.find(file => file.id === id)
      assert.ok(attachment)
      assert.equal(attachment.sha256, hash(bytes))
      assert.equal(attachment.content, bytes.toString('base64'))
      assert.equal('storageEtag' in attachment, false)
      versions.set(key, '"ccddee"')
      await assert.rejects(collectFiles(owner), /Object fixture unavailable/)
    } finally {
      await database.query('DELETE FROM chat_attachments WHERE id=$1', [id])
      await database.query('DELETE FROM chat_attachment_retirements WHERE "storageKey"=$1', [key])
      versions.delete(key)
      objects.delete(key)
    }
  })

  await t.test('all owned versions, binary capture and masked checkpoint round-trip; peer object IDs never reach storage', async () => {
    const rows: Array<{ id: string }> = []
    const scope = createTenantScope({ id: owner }, 'account-export')
    const authorization = await startExportAuthorization(scope, database, async () => {}, new AbortController().signal, assert.fail)
    for await (const row of scopedAccountExportFileRows(authorization)) rows.push(row)
    assert.equal(rows.length, 4)
    assert.equal(rows.some(file => foreign.versionIds.includes(file.id)), false)
    assert.equal(rows.some(file => file.id === peerRun), false)
    const before = fetched.length
    const result = await collectFiles(owner)
    assert.deepEqual(result.manifest, { complete: true, files: 4, exported: 4, unavailable: 0, bytes: first.length + second.length + capture.length + patch.length })
    const actual = (id: string) => Buffer.from((result.files.find((file) => file.id === id) as { content: string }).content, 'base64')
    assert.deepEqual(actual(own.versionIds[0]), first); assert.deepEqual(actual(own.versionIds[1]), second)
    assert.deepEqual(actual(captureId), capture); assert.deepEqual(actual(ownerRun), patch)
    const checkpoint = result.files.find((file) => file.id === ownerRun) as Record<string, unknown>
    assert.equal(checkpoint.baseCommit, baseCommit)
    assert.equal(checkpoint.files, 1)
    assert.equal(checkpoint.takenAt, takenAt.toISOString())
    assert.equal(checkpoint.updatedAt, updatedAt.toISOString())
    assert.equal(checkpoint.size, patch.length); assert.equal(checkpoint.sha256, hash(patch))
    // The exported commit identifies the real patch's base, without a new import/recovery subsystem.
    git('reset', '--hard', checkpoint.baseCommit)
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', repo, 'apply', '--binary', '-'], { input: gunzipSync(actual(ownerRun)) })
    assert.equal(readFileSync(join(repo, 'file'), 'utf8'), source)
    assert.equal((result.files.find((file) => file.id === own.versionIds[1]) as { version: number }).version, 2)
    assert.equal(JSON.stringify(result.files).includes('storageKey'), false)
    assert.equal(JSON.stringify(result.files).includes('workspaceId'), false, 'the tenant reference is never serialized')
    assert.ok(fetched.slice(before).every(key => !foreign.versionIds.some(id => key.includes(id))))
  })

  await t.test('peer files export only in the peer direction; owner storage keys never cross over', async () => {
    // The v1 seam allowed injecting a foreign file descriptor into the body;
    // the streaming seam enumerates rows live, so a foreign file can never be
    // supplied at all. What remains provable: each account sees exactly its
    // own files and the other account's object keys are never read.
    const before = fetched.length
    const result = await collectFiles(peer)
    assert.equal(result.manifest.files, 2)
    assert.ok(result.files.every(file => file.id === foreign.versionIds[0] || file.id === peerRun))
    assert.ok(fetched.slice(before).every(key => !own.versionIds.some(id => key.includes(id)) && key !== captureKey))
  })
  await t.test('missing or corrupt object bytes cannot become a complete valid JSON export', async () => {
    const key = `owned-object-${own.versionIds[0]}`, saved = objects.get(key)!
    objects.delete(key)
    await assert.rejects(collectFiles(owner), /Object fixture unavailable/)
    objects.set(key, Buffer.from('altered'))
    await assert.rejects(collectFiles(owner), /integrity mismatch/)
    objects.set(key, saved)
  })
  await t.test('canonical access is checked again after storage I/O; revoked access never finishes the file', async () => {
    const solo = await seedUser(database, 'portable-solo')
    const soloPersonal = await seedPersonalWorkspace(database, solo)
    const soloArtifact = await artifact(solo, soloPersonal, [Buffer.from('solo bytes')], true)
    const key = `owned-object-${soloArtifact.versionIds[0]}`
    await assert.rejects(collectFiles(solo, { assertCurrent: async () => {
      if (fetched.includes(key)) await database.query("UPDATE resource_access_policies SET visibility='quarantined' WHERE kind='artifact' AND id=$1", [soloArtifact.id])
    } }), /authorization changed|resource access revoked/)
    assert.ok(fetched.includes(key))
    await database.query("UPDATE resource_access_policies SET visibility='private' WHERE kind='artifact' AND id=$1", [soloArtifact.id])
  })

  await t.test('the final manifest waits for its last authorization checkpoint', async t => {
    const solo = await seedUser(database, 'portable-manifest')
    const soloPersonal = await seedPersonalWorkspace(database, solo)
    const bytes = Buffer.from('manifest-protected-bytes')
    await artifact(solo, soloPersonal, [bytes], true)
    const grant = await reserveExport(solo)
    assert.ok(grant.ok)
    t.after(() => releaseExport(solo, grant.id))
    const readExport = async (assertCurrent: () => Promise<void>) => {
      const body = streamAccountExport(createTenantScope({ id: solo }, 'account-export'), new Date(), {
        database, signal: new AbortController().signal, assertCurrent,
      })
      const reader = body.getReader()
      let text = '', error: unknown
      try {
        for (;;) {
          const next = await reader.read()
          if (next.done) break
          text += Buffer.from(next.value).toString('utf8')
        }
      } catch (caught) { error = caught } finally { reader.releaseLock() }
      return { text, error }
    }
    // Measure the final callback with the same real fixture, rather than
    // guessing from an output chunk: file enumeration still checks after the
    // last file, and ReadableStream may pull ahead of its consumer.
    let controlChecks = 0
    const control = await readExport(async () => {
      controlChecks++
      assert.ok(await isExportCurrent(solo, grant.token))
    })
    assert.equal(control.error, undefined)
    const completed = JSON.parse(control.text)
    assert.equal(completed.fileManifest.complete, true)
    assert.deepEqual(completed.files.map((file: { content: string }) => file.content), [bytes.toString('base64')])
    assert.ok(controlChecks > 0)

    let checks = 0, revoked = false
    const result = await readExport(async () => {
      if (++checks === controlChecks) {
        await releaseExport(solo, grant.id)
        revoked = true
      }
      // The real async store read also lets an incorrectly pre-enqueued
      // manifest reach the consumer before this callback rejects.
      if (!await isExportCurrent(solo, grant.token)) throw Error('final authorization revoked')
    })
    assert.equal(revoked, true, 'the fixture must revoke at the final authorization callback')
    assert.equal(checks, controlChecks, 'no earlier checkpoint may cause the refusal')
    assert.equal(await isExportCurrent(solo, grant.token), false, 'grant removal must persist')
    assert.match(String(result.error ?? ''), /final authorization revoked/)
    assert.equal(result.text.includes('"fileManifest"'), false, 'a revoked export cannot send a complete manifest')
  })

  await t.test('link/session authority revocation during a large file and consumer cancellation stop without a completion manifest', async () => {
    const solo = await seedUser(database, 'portable-large')
    const soloPersonal = await seedPersonalWorkspace(database, solo)
    const largeBytes = Buffer.alloc(2 * 1024 * 1024 + 7, 97)
    await artifact(solo, soloPersonal, [largeBytes], true)
    let fullExportChecks = 0
    await collectFiles(solo, { assertCurrent: async () => { fullExportChecks++ } })
    assert.ok(fullExportChecks >= Math.ceil(largeBytes.length / (64 * 1024)),
      `protected output must be checkpointed per 64 KiB chunk (observed ${fullExportChecks})`)
    const prefix = largeBytes.subarray(0, 3).toString('base64')
    let delivered = 0
    await assert.rejects(collectFiles(solo, {
      onChunk(chunk) { if (Buffer.from(chunk).toString().startsWith(prefix)) delivered++ },
      assertCurrent: async () => { if (delivered) throw Error('Export link revoked') },
    }), /Export link revoked/)
    assert.equal(delivered, 1, 'the next protected chunk must wait for renewed authority')
    // Consumer-side abortion and cancellation travel the same signal the route
    // wires to the browser connection.
    const controller = new AbortController()
    const aborting = collectFiles(solo, { signal: controller.signal })
    controller.abort()
    await assert.rejects(aborting, { name: 'AbortError' })
    // The Response wrapper around the full export stream honours reader cancellation.
    const body = streamAccountExport(createTenantScope({ id: solo }, 'account-export'), new Date(), { database, signal: new AbortController().signal, assertCurrent: async () => {} })
    const cancelled = body.getReader()
    await cancelled.read()
    await cancelled.cancel()
    assert.equal((await cancelled.read()).done, true)
    cancelled.releaseLock()
  })
  await t.test('recordings not ready and oversized checkpoints are explicitly incomplete, never empty successful files', async () => {
    await database.query(`UPDATE run_captures SET status='failed' WHERE id=$1`, [captureId])
    await database.query(`UPDATE run_checkpoints SET "unavailableReason"='too_large' WHERE "runId"=$1`, [ownerRun])
    const result = await collectFiles(owner)
    assert.deepEqual(result.manifest, { complete: false, files: 4, exported: 2, unavailable: 2, bytes: first.length + second.length })
    const unavailableRows = result.files.filter(file => file.id === captureId || file.id === ownerRun)
    assert.ok(unavailableRows.every(file => file.content === null && typeof file.unavailable === 'string'))
    const checkpoint = result.files.find(file => file.id === ownerRun) as Record<string, unknown>
    assert.equal(checkpoint.baseCommit, baseCommit)
    assert.equal(checkpoint.files, 1)
    assert.equal(checkpoint.takenAt, takenAt.toISOString())
    assert.equal(checkpoint.updatedAt, updatedAt.toISOString())
    // Capture row ownership is not an independent authority. Revoking the
    // canonical parent-thread ACL is what removes it from enumeration.
    await database.query("UPDATE resource_access_policies SET visibility='quarantined' WHERE kind='thread' AND id=$1", [ownerRun])
    const after = await collectFiles(owner)
    assert.equal(after.files.some(file => file.id === captureId), false)
    await database.query("UPDATE resource_access_policies SET visibility='private' WHERE kind='thread' AND id=$1", [ownerRun])
  })
})

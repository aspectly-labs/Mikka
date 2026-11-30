// G08-001: the account export is a tenant-authorized read. Team workspace
// content an account authored stops exporting the moment the membership is
// revoked — metadata, file bytes and object reads alike — while the account's
// own personal data keeps exporting. Real PostgreSQL, real membership
// operations; only the external object store is a fixture.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test, { mock } from 'node:test'
import { Pool } from 'pg'
import { gzipSync } from 'node:zlib'
import { dbUrl, seedAgent, seedIssue, seedPersonalWorkspace, seedRun, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const SENTINEL_TEAM = `TEAM-SENTINEL-${randomUUID().slice(0, 8)}`
const SENTINEL_PERSONAL = `PERSONAL-SENTINEL-${randomUUID().slice(0, 8)}`
const SENTINEL_LEGACY = `LEGACY-SENTINEL-${randomUUID().slice(0, 8)}`

test('account export follows live tenant authority: revocation removes team content everywhere', { skip: !dbUrl, timeout: 120_000 }, async t => {
  const database = new Pool({ connectionString: dbUrl, max: 4 })
  const owner = await seedUser(database, 'tenant-owner'), admin = await seedUser(database, 'tenant-admin'), peer = await seedUser(database, 'tenant-peer')
  const personal = await seedPersonalWorkspace(database, owner)
  const team = await seedWorkspace(database, admin, [{ userId: admin, role: 'admin' }, { userId: owner, role: 'member' }])
  const objects = new Map<string, Buffer>(), fetched: string[] = []
  let onServe: ((key: string, written: number) => Promise<void>) | undefined
  const server = createServer((request, response) => {
    const key = request.url!.slice(1), bytes = objects.get(key)
    fetched.push(key)
    if (!bytes) { response.writeHead(404).end(); return }
    response.writeHead(200)
    // Serve with an async gate before the export reader's 1 MiB recheck
    // boundary, so a test can commit a real revocation while the object bytes
    // are in flight: no further byte reaches the consumer until the gate's
    // work has committed, which makes the next recheck deterministic.
    const gate = Math.min(512 * 1024, bytes.length)
    response.write(bytes.subarray(0, gate), async () => {
      try { await onServe?.(key, gate) } finally {
        response.end(bytes.subarray(gate))
      }
    })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address === 'object')
  mock.module('../artifacts/storage.ts', { namedExports: { getArtifactObjectStream: async (key: string, signal: AbortSignal) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/${key}`, { signal })
    if (!response.ok || !response.body) throw Error('Object fixture unavailable')
    return response.body
  } } })
  const exportModule = await import('./export')
  const { createTenantScope } = await import('../tenant-scope')
  const { pool } = await import('../db')
  const { workspacePool } = await import('../workspace-db')
  t.after(async () => {
    await database.query('DELETE FROM artifacts WHERE "userId"=ANY($1::text[])', [[owner, peer]])
    await database.query('DELETE FROM agent_runs WHERE "userId"=ANY($1::text[])', [[owner, peer]])
    await database.query('DELETE FROM agents WHERE "userId"=ANY($1::text[])', [[owner, peer]])
    await database.query('DELETE FROM issues WHERE "userId"=ANY($1::text[])', [[owner, peer]])
    await database.query('DELETE FROM bots WHERE "ownerId"=ANY($1::text[])', [[owner, peer]])
    await database.query('DELETE FROM mikka_workspace_members WHERE "userId"=ANY($1::text[])', [[owner, admin, peer]])
    await database.query('DELETE FROM mikka_workspaces WHERE id=ANY($1::uuid[])', [[personal, team.id]])
    await database.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[owner, admin, peer]])
    await Promise.all([database.end(), pool.end(), workspacePool.end()])
    server.closeAllConnections(); server.close()
  })

  // One seam the two implementations share: the red run drives the legacy
  // materializing reader, the fixed run the streaming one. Assertions never change.
  const runExport = async (userId: string): Promise<{ text: string; json: unknown }> => {
    const options = { database, signal: new AbortController().signal, assertCurrent: async () => {} }
    const text = await new Response(exportModule.streamAccountExport(createTenantScope({ id: userId }, 'account-export'), new Date(), options)).text()
    try { return { text, json: JSON.parse(text) } } catch { return { text, json: null } }
  }

  const agent = await seedAgent(database, owner)
  const artifactIn = async (workspaceId: string | null, label: string, versions: Buffer[], remote = true) => {
    const id = randomUUID()
    await database.query('INSERT INTO artifacts(id,"userId","workspaceId",kind,title,"latestVersion") VALUES($1,$2,$3,\'markdown\',$4,$5)', [id, owner, workspaceId, `${label} title ${SENTINEL_TEAM}`, versions.length])
    const versionIds: string[] = []
    for (let index = 0; index < versions.length; index++) {
      const versionId = randomUUID(), key = `object-${versionId}`, bytes = versions[index]
      objects.set(key, bytes); versionIds.push(versionId)
      await database.query('INSERT INTO artifact_versions(id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName") VALUES($1,$2,$3,$4,$5,$6,$7,\'Fixture\')',
        [versionId, id, index + 1, remote ? key : 'inline', remote ? null : bytes.toString('utf8'), hash(bytes), bytes.length])
    }
    return { id, versionIds }
  }
  const runContent = async (runId: string, label: string) => {
    const captureId = randomUUID(), capture = Buffer.from(`${label} capture bytes ${SENTINEL_TEAM}`)
    const captureKey = `capture-${captureId}`; objects.set(captureKey, capture)
    await database.query(`INSERT INTO run_captures(id,"userId","runId",kind,"contentType",source,status,title,"storageKey",sha256,size) VALUES($1,$2,$3,'image','image/png','local','ready',$4,$5,$6,$7)`,
      [captureId, owner, runId, `${label} capture`, captureKey, hash(capture), capture.length])
    const patch = gzipSync(Buffer.from(`${label} patch ${SENTINEL_TEAM}`))
    await database.query('INSERT INTO run_checkpoints("runId","userId","baseCommit",patch,files,"takenAt","updatedAt") VALUES($1,$2,$3,$4,1,now(),now())', [runId, owner, 'a'.repeat(40), patch])
    return { captureId, captureKey }
  }

  // Team tenant content authored by the owner, each carrying the team sentinel.
  const teamArtifact = await artifactIn(team.id, `${SENTINEL_TEAM} artifact`, [Buffer.from(`${SENTINEL_TEAM} artifact body v1`), Buffer.from(`${SENTINEL_TEAM} artifact body v2`)])
  const teamRun = await seedRun(database, { userId: owner, agentId: agent, workspaceId: team.id })
  await database.query('UPDATE agent_runs SET prompt=$2 WHERE id=$1', [teamRun, `${SENTINEL_TEAM} thread prompt`])
  const teamRunFiles = await runContent(teamRun, SENTINEL_TEAM)
  await database.query('INSERT INTO run_messages (id,"runId","userId",text,"createdAt") VALUES (gen_random_uuid(),$1,$2,$3,now())', [teamRun, owner, `${SENTINEL_TEAM} thread message`])
  const teamIssue = await seedIssue(database, owner, team.id)
  await database.query('UPDATE issues SET title=$2 WHERE id=$1', [teamIssue, `${SENTINEL_TEAM} task title`])
  const teamBotId = randomUUID()
  await database.query('INSERT INTO bots(id,"ownerId","workspaceId",name) VALUES($1,$2,$3,$4)', [teamBotId, owner, team.id, `${SENTINEL_TEAM} bot`])
  await database.query('INSERT INTO coordinator_messages(id,"userId","botId",position,message,"createdAt") VALUES(gen_random_uuid(),$1,$2,1,$3,now())', [owner, teamBotId, JSON.stringify({ text: `${SENTINEL_TEAM} bot message` })])

  // Personal tenant content, and a legacy artifact with no trustworthy tenant binding.
  const personalArtifactBytes = Buffer.from(`${SENTINEL_PERSONAL} artifact body`)
  const personalArtifact = await artifactIn(personal, `${SENTINEL_PERSONAL} artifact`, [personalArtifactBytes])
  await database.query('UPDATE artifacts SET title=$2 WHERE id=$1', [personalArtifact.id, `${SENTINEL_PERSONAL} artifact title`])
  const personalRun = await seedRun(database, { userId: owner, agentId: agent, workspaceId: personal })
  await database.query('INSERT INTO run_messages (id,"runId","userId",text,"createdAt") VALUES (gen_random_uuid(),$1,$2,$3,now())', [personalRun, owner, `${SENTINEL_PERSONAL} thread message`])
  const legacyArtifact = await artifactIn(null, `${SENTINEL_LEGACY} artifact`, [Buffer.from(`${SENTINEL_LEGACY} body`)])

  await t.test('while a member, team and personal content both export', async () => {
    const before = fetched.length
    const { text, json } = await runExport(owner)
    assert.ok(json, 'valid complete export')
    assert.ok(text.includes(SENTINEL_TEAM), 'team sentinel present while membership is active')
    assert.ok(text.includes(SENTINEL_PERSONAL), 'personal sentinel present')
    assert.equal((json as unknown as { fileManifest: { complete: boolean } }).fileManifest.complete, true)
    const teamFetches = fetched.slice(before).filter(key => teamArtifact.versionIds.some(id => key.includes(id)))
    assert.ok(teamFetches.length >= 2, 'team artifact object bytes are read for a member')
  })

  await t.test('legacy rows without a trustworthy tenant binding never export', async () => {
    const { text } = await runExport(owner)
    assert.equal(text.includes(SENTINEL_LEGACY), false, 'unbound legacy artifact content is not guessed into the export')
    assert.equal(text.includes('LEGACY-SENTINEL'), false)
  })

  await t.test('after a real member removal, no team byte, metadata row or object read survives', async () => {
    const { removeMember } = await import('../workspace-admin/members')
    const removed = await removeMember(admin, team.id, owner)
    assert.equal(removed.removed, true)
    const before = fetched.length
    const { text, json } = await runExport(owner)
    assert.ok(json, 'the personal export still completes')
    assert.equal(text.includes(SENTINEL_TEAM), false, 'no team sentinel anywhere in the export')
    assert.ok(text.includes(SENTINEL_PERSONAL), 'personal content keeps exporting')
    assert.equal((json as unknown as { fileManifest: { complete: boolean } }).fileManifest.complete, true)
    const teamFetches = fetched.slice(before).filter(key =>
      teamArtifact.versionIds.some(id => key.includes(id)) || key === teamRunFiles.captureKey)
    assert.equal(teamFetches.length, 0, 'zero object reads for the revoked tenant')
    const parsed = json as unknown as { threads: { id: string }[]; tasks: { id: string }[]; artifacts: { id: string }[]; bots: { id: string }[] }
    assert.equal(parsed.threads.some(row => row.id === teamRun), false)
    assert.equal(parsed.tasks.some(row => row.id === teamIssue), false)
    assert.equal(parsed.artifacts.some(row => row.id === teamArtifact.id), false)
    assert.equal(parsed.bots.some(row => row.id === teamBotId), false)
  })

  await t.test('a suspension fences the tenant exactly like a removal', async () => {
    // Restore the membership, then suspend it: SCIM/suspension and removal are
    // the same fencing fact for the export reader.
    await database.query('INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$2,$3,\'member\',\'active\') ON CONFLICT DO NOTHING', [team.id, owner, `${owner}@example.invalid`])
    const control = await runExport(owner)
    assert.ok(control.text.includes(SENTINEL_TEAM), 'control: membership restored')
    await database.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [team.id, owner])
    const before = fetched.length
    const { text, json } = await runExport(owner)
    assert.equal(text.includes(SENTINEL_TEAM), false)
    assert.ok(json && (json as unknown as { fileManifest: { complete: boolean } }).fileManifest.complete === true, 'the reduced personal export still completes honestly')
    assert.equal(fetched.slice(before).filter(key => teamArtifact.versionIds.some(id => key.includes(id))).length, 0)
    await database.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [team.id, owner])
  })

  await t.test('revocation in the middle of a large protected file stops the stream with an identifiable failure', async () => {
    await database.query('INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$2,$3,\'member\',\'active\') ON CONFLICT DO NOTHING', [team.id, owner, `${owner}@example.invalid`])
    const large = randomUUID(), largeKey = `object-${large}`, largeBytes = Buffer.alloc(2 * 1024 * 1024 + 7, 97)
    objects.set(largeKey, largeBytes)
    await database.query('INSERT INTO artifacts(id,"userId","workspaceId",kind,title,"latestVersion") VALUES($1,$2,$3,\'markdown\',\'large team document\',1)', [large, owner, team.id])
    await database.query('INSERT INTO artifact_versions(id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName") VALUES($1,$2,1,$3,NULL,$4,$5,\'Fixture\')',
      [large, large, largeKey, hash(largeBytes), largeBytes.length])
    const { removeMember } = await import('../workspace-admin/members')
    onServe = async key => { if (key === largeKey) await removeMember(admin, team.id, owner) }
    let error: unknown
    try { await runExport(owner) } catch (failure) { error = failure }
    assert.ok(error instanceof Error, 'the stream fails rather than completing')
    assert.match((error as Error).message, /workspace|revoked|unavailable|ownership/i, 'the failure is identifiable, never a false complete export')
    onServe = undefined
    await database.query('DELETE FROM artifacts WHERE id=$1', [large])
  })
})

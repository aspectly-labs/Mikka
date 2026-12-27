#!/usr/bin/env node
/**
 * Compiled-entry acceptance matrix for account export authorization.
 *
 * The application under test is .output only. Authentication, workspace
 * membership, Enterprise admission, resource ACLs and account_data_exports are
 * the real compiled/database implementations. The single fixture is the
 * external S3-compatible object endpoint; it deliberately pauses selected
 * object reads so revocation can be committed inside a byte-stream checkpoint.
 */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { Pool } from 'pg'

const root = process.cwd()
const sha = process.env.MIKKA_TEST_DEPLOYMENT_SHA ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const environmentFile = process.env.MIKKA_TEST_ENVIRONMENT_FILE ?? '/tmp/export-http-environment.json'
const databaseUrl = process.env.E2E_DATABASE_URL
const authSecret = process.env.BETTER_AUTH_SECRET ?? (fs.existsSync('/tmp/http-auth-secret') ? fs.readFileSync('/tmp/http-auth-secret', 'utf8').trim() : '')
if (!databaseUrl || !authSecret || !fs.existsSync(environmentFile)) throw new Error('HTTP matrix requires E2E_DATABASE_URL, BETTER_AUTH_SECRET and MIKKA_TEST_ENVIRONMENT_FILE')
const environment = JSON.parse(fs.readFileSync(environmentFile, 'utf8'))
assert.equal(environment.deploymentSha, sha, 'bootstrapped environment must bind the exact compiled revision')
const origin = environment.origin
const originUrl = new URL(origin)
const port = Number(originUrl.port)
assert.equal(originUrl.hostname, '127.0.0.1')
assert.equal(environment.basePath, '/mikka')

const built = JSON.parse(fs.readFileSync(path.join(root, '.output/mikka-build.json'), 'utf8'))
assert.equal(built.revision, sha, 'compiled build revision mismatch')
assert.equal(built.testDeploymentSha, sha, 'compiled test deployment revision mismatch')

const database = new Pool({ connectionString: databaseUrl, max: 8 })
const suffix = randomUUID().slice(0, 8)
const checks = []
async function record(name, fn) {
  const started = performance.now()
  try {
    const detail = await fn()
    checks.push({ name, status: 'pass', durationMs: Math.round(performance.now() - started), ...(detail ? { detail } : {}) })
  } catch (error) {
    checks.push({ name, status: 'fail', durationMs: Math.round(performance.now() - started), error: String(error?.stack ?? error) })
  }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const objects = new Map()
const controlled = new Map()
const objectRequests = []
function objectKeyParts(requestUrl) {
  const pathname = new URL(requestUrl, 'http://fixture.invalid').pathname
  const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent)
  return { bucket: parts[0], key: parts.slice(1).join('/') }
}
const objectServer = http.createServer((request, response) => {
  void (async () => {
    const { bucket, key } = objectKeyParts(request.url ?? '/')
    if (bucket !== 'export-fixture') { response.writeHead(404).end(); return }
    if (request.method === 'PUT') {
      const chunks = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      objects.set(key, Buffer.concat(chunks))
      response.writeHead(200, { etag: `"${createHash('sha256').update(key).digest('hex')}"` }).end()
      return
    }
    if (!objects.has(key)) { response.writeHead(404).end(); return }
    const bytes = objects.get(key)
    objectRequests.push({ method: request.method, key, at: new Date().toISOString() })
    if (request.method === 'HEAD') {
      response.writeHead(200, { 'content-length': String(bytes.byteLength) }).end()
      return
    }
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    const control = controlled.get(key)
    response.writeHead(200, { 'content-length': String(bytes.byteLength), 'content-type': 'application/octet-stream' })
    if (!control) { response.end(bytes); return }
    const firstLength = Math.min(control.firstBytes, bytes.byteLength)
    await new Promise(resolve => response.write(bytes.subarray(0, firstLength), () => {
      control.firstServed.resolve()
      resolve()
    }))
    await control.gate.promise
    if (request.destroyed || response.destroyed) return
    response.end(bytes.subarray(firstLength))
  })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end() })
})
await new Promise(resolve => objectServer.listen(0, '127.0.0.1', resolve))
const objectPort = objectServer.address().port
const objectEndpoint = `http://127.0.0.1:${objectPort}`

function largeBytes(seed, size = 1536 * 1024) {
  const block = createHash('sha256').update(seed).digest()
  const out = Buffer.alloc(size)
  for (let offset = 0; offset < size; offset += block.length) block.copy(out, offset)
  return out
}
function controlledObject(key, bytes) {
  objects.set(key, bytes)
  const control = { firstBytes: 512 * 1024, firstServed: deferred(), gate: deferred() }
  controlled.set(key, control)
  return control
}

const serverLog = '/tmp/export-http-compiled-server.log'
for (const file of [serverLog]) try { fs.unlinkSync(file) } catch {}
const logFd = fs.openSync(serverLog, 'a')
const childEnv = {
  ...process.env,
  NODE_ENV: 'production',
  E2E_DATABASE_URL: databaseUrl,
  MIKKA_DATABASE_URL: databaseUrl,
  DATABASE_URL: databaseUrl,
  ORVILO_DATABASE_URL: databaseUrl,
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: authSecret,
  MIKKA_TEST_DEPLOYMENT_SHA: sha,
  MIKKA_TEST_ENVIRONMENT_FILE: environmentFile,
  MIKKA_LOCAL_TEST_ACCOUNTS: '1',
  S3_ENDPOINT: objectEndpoint,
  S3_BUCKET: 'export-fixture',
  S3_ACCESS_KEY_ID: 'fixture-access',
  S3_SECRET_ACCESS_KEY: 'fixture-secret',
  S3_REGION: 'us-east-1',
  NITRO_HOST: '127.0.0.1',
  NITRO_PORT: String(port),
  HOST: '127.0.0.1',
  PORT: String(port),
}
for (const name of ['R2_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ARTIFACTS_BUCKET', 'MIKKA_FIXTURE']) delete childEnv[name]
const server = spawn(process.execPath, ['scripts/start-app.mjs', '--hostname', '127.0.0.1', '--port', String(port)], {
  cwd: root, env: childEnv, stdio: ['ignore', 'pipe', logFd],
})

async function waitReady() {
  const lines = createInterface({ input: server.stdout })
  const ready = (async () => {
    for await (const line of lines) {
      if (/^Ready in \d+ms$/.test(line)) return
    }
    throw new Error(`compiled server exited before readiness; see ${serverLog}`)
  })()
  const exited = once(server, 'exit').then(([code, signal]) => {
    throw new Error(`compiled server exited before readiness (${signal ?? code}); see ${serverLog}`)
  })
  const timeout = AbortSignal.timeout(60_000)
  const timedOut = new Promise((_, reject) => timeout.addEventListener('abort', () => reject(new Error(`compiled server did not become ready; see ${serverLog}`)), { once: true }))
  await Promise.race([ready, exited, timedOut])
}

function cookiesFrom(response) {
  const values = response.headers.getSetCookie?.() ?? []
  const cookies = new Map()
  for (const value of values) {
    const [pair] = value.split(';')
    const index = pair.indexOf('=')
    if (index > 0) cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim())
  }
  return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}
async function signup(label) {
  const email = `${label}-${suffix}@example.test`
  const password = randomBytes(24).toString('base64url')
  const response = await fetch(`${origin}/mikka/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, 'x-forwarded-for': `198.18.${randomBytes(1)[0]}.${1 + randomBytes(1)[0] % 254}` },
    body: JSON.stringify({ email, password, name: label }),
  })
  const text = await response.text()
  assert.equal(response.status, 200, `signup ${label}: ${response.status} ${text.slice(0, 200)}`)
  const cookie = cookiesFrom(response)
  assert.ok(cookie.includes('session'), `signup ${label} did not return a session cookie`)
  const { rows: [row] } = await database.query('SELECT id FROM "user" WHERE email=$1', [email])
  assert.ok(row?.id, `signup ${label} user row missing`)
  return { label, email, password, cookie, id: row.id }
}

async function personalWorkspace(userId) {
  const existing = (await database.query('SELECT id FROM mikka_workspaces WHERE "userId"=$1 AND kind=\'personal\'', [userId])).rows[0]
  if (existing) return existing.id
  const id = randomUUID()
  await database.query('INSERT INTO mikka_workspaces(id,"userId",name,slug,kind) VALUES($1,$2,\'Personal\',$3,\'personal\')', [id, userId, `personal-${id}`])
  await database.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status) VALUES($1,$2,$2,$3,\'admin\',\'active\')', [id, userId, `${userId}@example.invalid`])
  return id
}
async function seedAgent(userId) {
  const id = randomUUID()
  await database.query('INSERT INTO agents(id,"userId",harness,name) VALUES($1,$2,\'codex\',$3)', [id, userId, `agent-${id.slice(0, 8)}`])
  return id
}
async function seedRun(userId, agentId, workspaceId) {
  const id = randomUUID()
  await database.query('INSERT INTO agent_runs(id,"userId","agentId","workspaceId",status,prompt) VALUES($1,$2,$3,$4,\'succeeded\',$5)', [id, userId, agentId, workspaceId, `matrix-${id}`])
  return id
}
async function seedMessage(runId, userId, text) {
  await database.query('INSERT INTO run_messages(id,"runId","userId",text) VALUES($1,$2,$3,$4)', [randomUUID(), runId, userId, text])
}
async function seedIssue(userId, workspaceId, title) {
  const id = randomUUID()
  await database.query(`INSERT INTO issues(id,"userId","workspaceId","ownershipState",scope,"linearSyncPolicy","linearSyncBlocked",title,content,status,priority)
    VALUES($1,$2,$3,'bound','workspace','disabled',true,$4,'{"type":"doc"}','todo','normal')`, [id, userId, workspaceId, title])
  return id
}
async function seedArtifact(userId, workspaceId, title, bytes, key) {
  const artifactId = randomUUID()
  const versionId = randomUUID()
  await database.query('INSERT INTO artifacts(id,"userId","workspaceId",kind,title,"latestVersion") VALUES($1,$2,$3,\'html\',$4,1)', [artifactId, userId, workspaceId, title])
  objects.set(key, bytes)
  await database.query('INSERT INTO artifact_versions(id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName") VALUES($1,$2,1,$3,NULL,$4,$5,\'matrix\')',
    [versionId, artifactId, key, createHash('sha256').update(bytes).digest('hex'), bytes.byteLength])
  return { artifactId, versionId, key }
}

const { reserveExport } = await import('../../lib/account/export.ts')
async function reserve(userId) {
  const reservation = await reserveExport(userId, new Date())
  assert.equal(reservation.ok, true, 'export reservation must use the real store successfully')
  return reservation
}
async function download(user, token, onStart) {
  const response = await fetch(`${origin}/mikka/api/account/export/${token}`, { headers: { cookie: user.cookie }, redirect: 'manual' })
  if (response.status !== 200) return { status: response.status, text: await response.text(), error: null }
  const reading = (async () => {
    try { return { text: await response.text(), error: null } }
    catch (error) { return { text: '', error: String(error?.message ?? error) } }
  })()
  if (onStart) await onStart()
  const body = await reading
  return { status: response.status, ...body }
}
function assertIncompleteExport(outcome) {
  assert.equal(outcome.status, 200)
  assert.ok(!outcome.text?.includes('"fileManifest":{"complete":true'), 'revoked export must not contain a complete file manifest')
  if (!outcome.error) {
    let parsed = null
    try { parsed = JSON.parse(outcome.text) } catch {}
    assert.equal(parsed, null, 'revoked export must not false-complete as valid JSON')
  }
}

await waitReady()

const [ownerValid, ownerMember, ownerAcl, ownerEnterprise, teamAdmin, peer] = await Promise.all([
  signup('export-valid'), signup('export-member'), signup('export-acl'), signup('export-enterprise'), signup('export-admin'), signup('export-peer'),
])

const team = randomUUID()
await database.query('INSERT INTO mikka_workspaces(id,"userId",name,slug) VALUES($1,$2,$3,$4)', [team, teamAdmin.id, `Matrix Team ${suffix}`, `matrix-${suffix}`])
for (const user of [teamAdmin, ownerValid, ownerMember, ownerAcl, ownerEnterprise, peer]) {
  await database.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status) VALUES($1,$2,$3,$4,$5,\'active\')',
    [team, user.id, user.label, user.email, user === teamAdmin ? 'admin' : 'member'])
}

const organization = randomUUID()
await database.query('INSERT INTO mikka_organizations(id,name,"createdBy") VALUES($1,$2,$3)', [organization, `Matrix Org ${suffix}`, teamAdmin.id])
await database.query('INSERT INTO mikka_organization_members("organizationId","userId",role,status,name,email) VALUES($1,$2,\'owner\',\'active\',$3,$4)', [organization, teamAdmin.id, teamAdmin.label, teamAdmin.email])
await database.query('INSERT INTO mikka_organization_workspaces("workspaceId","organizationId") VALUES($1,$2)', [team, organization])
await database.query('INSERT INTO enterprise_org_policy("organizationId","enforceSso","allowMachineCredentials") VALUES($1,false,true)', [organization])

const validPersonal = await personalWorkspace(ownerValid.id)
const validAgent = await seedAgent(ownerValid.id)
const personalThread = await seedRun(ownerValid.id, validAgent, validPersonal)
await seedMessage(personalThread, ownerValid.id, `personal-thread-${suffix}`)
const validTask = await seedIssue(ownerValid.id, validPersonal, `valid-task-${suffix}`)
const validObjectBytes = Buffer.from(`valid object bytes ${suffix}\n`)
const validArtifact = await seedArtifact(ownerValid.id, validPersonal, `valid-artifact-${suffix}`, validObjectBytes, `valid/${suffix}.html`)
const legacySentinel = `legacy-null-bot-${suffix}`
await database.query('INSERT INTO coordinator_messages(id,"userId","botId",position,message) VALUES($1,$2,NULL,1,$3)', [randomUUID(), ownerValid.id, JSON.stringify({ role: 'user', content: legacySentinel })])

const adminAgent = await seedAgent(teamAdmin.id)
const sharedThread = await seedRun(teamAdmin.id, adminAgent, team)
await seedMessage(sharedThread, teamAdmin.id, `shared-thread-${suffix}`)
await database.query("UPDATE resource_access_policies SET visibility='shared' WHERE kind='thread' AND id=$1", [sharedThread])

const revocationArtifacts = {}
for (const [key, user] of [['member', ownerMember], ['acl', ownerAcl], ['enterprise', ownerEnterprise]]) {
  const objectKey = `${key}/${suffix}.html`
  const bytes = largeBytes(`${key}-${suffix}`)
  const control = controlledObject(objectKey, bytes)
  revocationArtifacts[key] = { ...(await seedArtifact(user.id, team, `${key}-artifact-${suffix}`, bytes, objectKey)), control }
}

const validReservation = await reserve(ownerValid.id)

await record('unauthenticated export link is refused before the export store', async () => {
  const response = await fetch(`${origin}/mikka/api/account/export/mkx_${'A'.repeat(43)}`, { redirect: 'manual' })
  assert.equal(response.status, 401)
  await response.body?.cancel()
  return { status: response.status }
})

await record('foreign authenticated member cannot claim another account\'s export grant', async () => {
  const outcome = await download(peer, validReservation.token)
  assert.equal(outcome.status, 404)
  return { status: outcome.status }
})

await record('valid compiled export includes canonical owner/shared metadata, object bytes and migrated NULL-bot history', async () => {
  const outcome = await download(ownerValid, validReservation.token)
  assert.equal(outcome.status, 200)
  assert.equal(outcome.error, null)
  const data = JSON.parse(outcome.text)
  assert.equal(data.profile.id, ownerValid.id)
  assert.ok(data.threads.some(row => row.id === personalThread), 'personal thread missing')
  assert.ok(data.threads.some(row => row.id === sharedThread), 'canonical shared team thread missing')
  assert.ok(data.tasks.some(row => row.id === validTask), 'task missing')
  assert.ok(data.botMessages.some(row => JSON.stringify(row.message).includes(legacySentinel)), 'legacy NULL-bot Coordinator history missing')
  const file = data.files.find(row => row.id === validArtifact.versionId)
  assert.ok(file, 'object-backed artifact file missing')
  assert.equal(Buffer.from(file.content, 'base64').equals(validObjectBytes), true, 'object bytes differ')
  assert.equal(data.fileManifest.complete, true)
  assert.ok(objectRequests.some(row => row.method === 'GET' && row.key === validArtifact.key), 'compiled export did not use the external object interface')
  return { bytes: outcome.text.length, objectGets: objectRequests.filter(row => row.method === 'GET').length }
})

await record('expired grant is refused by the real export store', async () => {
  await database.query('UPDATE account_data_exports SET "expiresAt"=now()-interval \'1 second\' WHERE id=$1', [validReservation.id])
  const outcome = await download(ownerValid, validReservation.token)
  assert.equal(outcome.status, 404)
  return { status: outcome.status }
})

await record('workspace membership revocation after export start prevents false completion', async () => {
  const reservation = await reserve(ownerMember.id)
  const fixture = revocationArtifacts.member.control
  const outcome = await download(ownerMember, reservation.token, async () => {
    await fixture.firstServed.promise
    await database.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [team, ownerMember.id])
    fixture.gate.resolve()
  })
  assertIncompleteExport(outcome)
  return { streamError: outcome.error, bytes: outcome.text.length }
})

await record('canonical ACL restriction after export start prevents false completion', async () => {
  const reservation = await reserve(ownerAcl.id)
  const fixture = revocationArtifacts.acl.control
  const outcome = await download(ownerAcl, reservation.token, async () => {
    await fixture.firstServed.promise
    await database.query("UPDATE resource_access_policies SET visibility='quarantined' WHERE kind='artifact' AND id=$1", [revocationArtifacts.acl.artifactId])
    fixture.gate.resolve()
  })
  assertIncompleteExport(outcome)
  return { streamError: outcome.error, bytes: outcome.text.length }
})

await record('Enterprise admission loss after export start prevents false completion', async () => {
  const reservation = await reserve(ownerEnterprise.id)
  const fixture = revocationArtifacts.enterprise.control
  const outcome = await download(ownerEnterprise, reservation.token, async () => {
    await fixture.firstServed.promise
    await database.query('UPDATE enterprise_org_policy SET "enforceSso"=true WHERE "organizationId"=$1', [organization])
    fixture.gate.resolve()
  })
  assertIncompleteExport(outcome)
  return { streamError: outcome.error, bytes: outcome.text.length }
})

const failed = checks.filter(check => check.status === 'fail')
const evidence = {
  version: 1,
  revision: sha,
  compiledRevision: built.revision,
  measuredAt: new Date().toISOString(),
  origin,
  database: new URL(databaseUrl).pathname.slice(1),
  objectFixture: { endpoint: objectEndpoint, requests: objectRequests.length },
  checks,
  serverLog,
}
console.log(JSON.stringify(evidence, null, 2))

server.kill('SIGTERM')
objectServer.close()
await database.end()
fs.closeSync(logFd)
if (failed.length) {
  console.error(`compiled HTTP matrix failed: ${failed.map(check => check.name).join('; ')}`)
  process.exitCode = 1
}

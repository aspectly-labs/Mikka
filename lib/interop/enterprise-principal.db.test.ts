// Enterprise machine credentials keep the principal verified during PAT authentication
// through every `/api/v1` adapter hop, against real Workspace/Enterprise admission.
import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { dbUrl, seedBot, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'
import { isolateCoordinatorWakes } from '../../tests/support/coordinator-wake'

test('v1 PAT Enterprise principal survives threads, bots, Drive and grant management adapters', { skip: !dbUrl, timeout: 120_000 }, async t => {
  const wakes = await isolateCoordinatorWakes(t)
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { pool: appPool } = await import('../db')
  const { workspacePool } = await import('../workspace-db')
  const users: string[] = []
  const organizationId = randomUUID()
  let teamId = ''
  let volumeId = ''
  t.after(async () => {
    await wakes.flush()
    if (teamId) {
      await pool.query('DELETE FROM coordinator_events WHERE "userId"=ANY($1)', [users])
      await pool.query('DELETE FROM drive_volumes WHERE "workspaceId"=$1', [teamId])
      await pool.query('DELETE FROM agent_runs WHERE "userId"=ANY($1)', [users])
      await pool.query('DELETE FROM agents WHERE "userId"=ANY($1)', [users])
      await pool.query('DELETE FROM bots WHERE "ownerId"=ANY($1)', [users])
    }
    await pool.query('DELETE FROM enterprise_scim_user WHERE "organizationId"=$1', [organizationId])
    await pool.query('DELETE FROM enterprise_scim_connection WHERE "organizationId"=$1', [organizationId])
    await pool.query('DELETE FROM enterprise_sso_provider WHERE "organizationScopeId"=$1', [organizationId])
    await pool.query('DELETE FROM enterprise_org_policy WHERE "organizationId"=$1', [organizationId])
    await pool.query('DELETE FROM mikka_organization_workspaces WHERE "organizationId"=$1', [organizationId])
    await pool.query('DELETE FROM mikka_organization_members WHERE "organizationId"=$1', [organizationId])
    await pool.query('DELETE FROM mikka_organizations WHERE id=$1', [organizationId])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })

  const { hashPersonalAccessToken } = await import('../tokens/format')
  const { createRequestScope, runRequestScope } = await import('../../apps/api/src/context')
  const threads = await import('../../app/api/v1/threads/route')
  const threadMessages = await import('../../app/api/v1/threads/[runId]/messages/route')
  const bots = await import('../../app/api/v1/bots/route')
  const botMessages = await import('../../app/api/v1/bots/[botId]/messages/route')
  const driveVolumes = await import('../../app/api/v1/drive/volumes/route')
  const driveFiles = await import('../../app/api/v1/drive/volumes/[volumeId]/files/route')
  const grants = await import('../../app/api/v1/grants/[kind]/[resourceId]/route')

  const owner = await seedUser(pool, 'g03-owner')
  const subject = await seedUser(pool, 'g03-subject')
  const unrelated = await seedUser(pool, 'g03-unrelated')
  users.push(owner, subject, unrelated)
  const team = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: subject, role: 'admin' }])
  teamId = team.id
  const other = await seedWorkspace(pool, subject, [{ userId: subject, role: 'admin' }])
  const bot = await seedBot(pool, team.id, subject)
  const agent = randomUUID(), thread = randomUUID()
  await pool.query('INSERT INTO agents(id,"userId",harness,name) VALUES($1,$2,\'codex\',\'G03 agent\')', [agent, subject])
  await pool.query('INSERT INTO agent_runs(id,"userId","agentId","workspaceId",status) VALUES($1,$2,$3,$4,\'running\')', [thread, subject, agent, team.id])
  await pool.query('INSERT INTO run_chunks(id,"runId",seq,chunk) VALUES(gen_random_uuid(),$1,1,$2)', [thread, JSON.stringify({ type: 'text-delta', delta: 'Enterprise thread.' })])

  await pool.query('INSERT INTO mikka_organizations(id,name,"createdBy") VALUES($1,$2,$3)', [organizationId, `G03 org ${organizationId.slice(0, 8)}`, owner])
  for (const userId of [owner, subject]) {
    await pool.query(`INSERT INTO mikka_organization_members("organizationId","userId",role,status,name,email)
      VALUES($1,$2,'member','active',$2,$3)`, [organizationId, userId, `${userId}@example.invalid`])
  }
  await pool.query('INSERT INTO mikka_organization_workspaces("workspaceId","organizationId") VALUES($1,$2)', [team.id, organizationId])
  await pool.query('INSERT INTO enterprise_org_policy("organizationId","enforceSso","allowMachineCredentials") VALUES($1,true,true)', [organizationId])
  const providerId = `sso-${randomUUID()}`, connectionId = randomUUID()
  await pool.query(`INSERT INTO enterprise_sso_provider(id,"providerId","organizationId","organizationScopeId","userId",issuer,domain,"domainVerified","oidcConfig","domainTokenHash")
    VALUES($1,$1,$2,$3,$4,$5,'g03.example.invalid',true,'{}',$6)`,
    [providerId, organizationId, organizationId, owner, `https://idp.example.invalid/${providerId}`, randomBytes(32).toString('hex')])
  await pool.query('INSERT INTO enterprise_scim_connection(id,"organizationId","providerId","tokenHash") VALUES($1,$2,$3,$4)', [connectionId, organizationId, providerId, randomBytes(32).toString('hex')])
  await pool.query(`INSERT INTO enterprise_scim_user(id,"connectionId","organizationId","externalId","userName","userId",active,deleted,document)
    VALUES($1,$2,$3,$4,$5,$6,true,false,'{}'::jsonb)`, [randomUUID(), connectionId, organizationId, `ext-${subject}`, `${subject}@example.invalid`, subject])

  const grant = (kind: string, id: string, capabilities: string[]) => pool.query(
    `INSERT INTO resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities)
     VALUES($1,$2,'account',$3,$4) ON CONFLICT DO NOTHING`, [kind, id, subject, capabilities])
  await grant('thread', thread, ['canReadContent', 'canSteer'])
  await grant('bot', bot, ['canDiscover', 'canReadContent', 'canSteer'])

  const allScopes = ['threads:read', 'threads:write', 'bots:read', 'bots:write', 'drive:read', 'drive:write', 'grants:read', 'grants:write'] as const
  // Fixed token fixtures are inserted directly: creation is a separate human management flow,
  // while this regression begins with already-issued machine credentials.
  const insertPat = async (userId: string, workspaceId: string, name: string, scopes: readonly string[]) => {
    const id = randomUUID(), token = `mkp_${randomBytes(32).toString('base64url')}`
    await pool.query(`INSERT INTO personal_access_tokens(id,"userId","workspaceId",name,"tokenHash",hint,scopes)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [id, userId, workspaceId, name, hashPersonalAccessToken(token), token.slice(-4), [...scopes]])
    return { id, token }
  }
  const pat = await insertPat(subject, team.id, 'g03 enterprise pat', allScopes)
  const wrongScopePat = await insertPat(subject, team.id, 'g03 read only', ['threads:read'])
  const crossPat = await insertPat(subject, other.id, 'g03 cross workspace', allScopes)
  const revokedPat = await insertPat(subject, team.id, 'g03 revoked', allScopes)
  await pool.query('UPDATE personal_access_tokens SET "revokedAt"=now() WHERE id=$1', [revokedPat.id])

  const scoped = <T>(request: Request, work: () => Promise<T>) => runRequestScope(createRequestScope(request), work)
  const headersFor = (bearer: string | null, cookie?: string, json = false) => {
    const headers = new Headers()
    if (bearer) headers.set('authorization', `Bearer ${bearer}`)
    if (cookie) headers.set('cookie', cookie)
    if (json) headers.set('content-type', 'application/json')
    return headers
  }
  const listThreads = async (bearer: string | null = pat.token, cookie?: string) => {
    const request = new Request('http://localhost/mikka/api/v1/threads', { headers: headersFor(bearer, cookie) })
    return scoped(request, () => threads.GET(request))
  }
  const applicationCookie = async (userId: string) => {
    const { auth } = await import('../auth')
    const context = await auth.$context
    const session = await context.internalAdapter.createSession(userId)
    assert.ok(session)
    const signature = createHmac('sha256', context.secret).update(session.token).digest('base64')
    return `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`
  }

  const baseline = await listThreads()
  assert.equal(baseline.status, 200, await baseline.clone().text())
  const baselineBody = await baseline.json() as { threads: { rootRunId: string }[] }
  assert.ok(baselineBody.threads.some(row => row.rootRunId === thread), 'the positive thread grant is visible')

  const threadReadRequest = new Request(`http://localhost/mikka/api/v1/threads/${thread}/messages`, { headers: headersFor(pat.token) })
  const threadRead = await scoped(threadReadRequest, () => threadMessages.GET(threadReadRequest, { params: Promise.resolve({ runId: thread }) }))
  assert.equal(threadRead.status, 200, await threadRead.clone().text())
  const threadWriteRequest = new Request(`http://localhost/mikka/api/v1/threads/${thread}/messages`, { method: 'POST', headers: headersFor(pat.token, undefined, true), body: JSON.stringify({ text: 'enterprise peer note', key: `g03-thread-${randomUUID()}` }) })
  const threadWrite = await scoped(threadWriteRequest, () => threadMessages.POST(threadWriteRequest, { params: Promise.resolve({ runId: thread }) }))
  assert.equal(threadWrite.status, 202, await threadWrite.clone().text())

  const botReadRequest = new Request('http://localhost/mikka/api/v1/bots', { headers: headersFor(pat.token) })
  const botRead = await scoped(botReadRequest, () => bots.GET(botReadRequest))
  assert.equal(botRead.status, 200, await botRead.clone().text())
  const botWriteRequest = new Request(`http://localhost/mikka/api/v1/bots/${bot}/messages`, { method: 'POST', headers: headersFor(pat.token, undefined, true), body: JSON.stringify({ text: 'enterprise bot note', key: `g03-bot-${randomUUID()}` }) })
  const botWrite = await scoped(botWriteRequest, () => botMessages.POST(botWriteRequest, { params: Promise.resolve({ botId: bot }) }))
  assert.equal(botWrite.status, 202, await botWrite.clone().text())

  const driveListRequest = new Request(`http://localhost/mikka/api/v1/drive/volumes?scope=thread&scopeId=${thread}`, { headers: headersFor(pat.token) })
  const driveList = await scoped(driveListRequest, () => driveVolumes.GET(driveListRequest))
  assert.equal(driveList.status, 200, await driveList.clone().text())
  const driveWrite = async (bearer: string, path: string, mutationId: string, expectedDigest: string) => {
    const request = new Request('http://localhost/mikka/api/v1/drive/volumes', { method: 'PUT', headers: headersFor(bearer, undefined, true),
      body: JSON.stringify({ scope: 'thread', scopeId: thread, path, content: `content:${path}`, expectedDigest, mutationId }) })
    return scoped(request, () => driveVolumes.PUT(request))
  }
  const firstWrite = await driveWrite(pat.token, 'enterprise.txt', `g03-drive-a-${randomUUID()}`, '0'.repeat(64))
  assert.equal(firstWrite.status, 409, 'the first write creates the folder and returns its empty head for the existing CAS retry contract')
  const firstHead = (await firstWrite.json() as { headDigest: string }).headDigest
  const positiveWrite = await driveWrite(pat.token, 'enterprise.txt', `g03-drive-b-${randomUUID()}`, firstHead)
  assert.equal(positiveWrite.status, 200, await positiveWrite.clone().text())
  const written = await positiveWrite.json() as { volumeId: string; headDigest: string }
  volumeId = written.volumeId
  const fileRequest = new Request(`http://localhost/mikka/api/v1/drive/volumes/${volumeId}/files?path=enterprise.txt`, { headers: headersFor(pat.token) })
  const file = await scoped(fileRequest, () => driveFiles.GET(fileRequest, { params: Promise.resolve({ volumeId }) }))
  assert.equal(file.status, 200, await file.clone().text())
  assert.equal((await file.json() as { content: string }).content, 'content:enterprise.txt')

  const grantRequest = new Request(`http://localhost/mikka/api/v1/grants/thread/${thread}`, { headers: headersFor(pat.token) })
  const grantList = await scoped(grantRequest, () => grants.GET(grantRequest, { params: Promise.resolve({ kind: 'thread', resourceId: thread }) }))
  assert.equal(grantList.status, 200, await grantList.clone().text())

  await t.test('a committed PAT revocation defeats a grant write waiting on the resource lock', async t => {
    const recipient = await seedBot(pool, team.id, owner)
    const { revokePersonalAccessToken, rotatePersonalAccessToken } = await import('../tokens/store')
    const { actingContext } = await import('../activity-actor')
    const put = (bearer: string, capabilities: string[], subjectId = recipient) => {
      const request = new Request(`http://localhost/mikka/api/v1/grants/thread/${thread}`, {
        method: 'PUT', headers: headersFor(bearer, undefined, true),
        body: JSON.stringify({ subjectKind: 'bot', subjectId, capabilities }),
      })
      return scoped(request, () => grants.PUT(request, { params: Promise.resolve({ kind: 'thread', resourceId: thread }) }))
    }
    const state = async (subjectId = recipient) => ({
      grants: (await pool.query(`SELECT capabilities FROM resource_access_grants
        WHERE "resourceKind"='thread' AND "resourceId"=$1 AND "subjectKind"='bot' AND "subjectId"=$2`, [thread, subjectId])).rows,
      events: (await pool.query(`SELECT id FROM resource_access_events WHERE "resourceKind"='thread' AND "resourceId"=$1
        AND detail->>'subjectId'=$2 ORDER BY id`, [thread, subjectId])).rows,
    })
    const blockedWriter = async (blockerPid: number, table: string, finished = () => false): Promise<number | null> => {
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && !finished()) {
        const { rows } = await pool.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
          AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%'||$2||'%'`, [blockerPid, table])
        if (rows[0]) return rows[0].pid
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      return null
    }
    for (const replace of [false, true]) await t.test(replace ? 'replace existing grant' : 'create new grant', async () => {
      if (replace) assert.equal((await put(pat.token, ['canReadContent'])).status, 200, 'a current Enterprise PAT can grant access')
      const credential = await insertPat(subject, team.id, 'g03 concurrent grant', allScopes)
      const before = await state()
      const blocker = await pool.connect()
      let pending: Promise<Response> | undefined
      try {
        await blocker.query('BEGIN')
        await blocker.query(`SELECT id FROM resource_access_policies WHERE kind='thread' AND id=$1 FOR UPDATE`, [thread])
        const { rows: [{ pid }] } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        pending = put(credential.token, ['canReadContent', 'canSteer'])
        // Observe the actual database wait, rather than guessing when authentication finished.
        assert.ok(await blockedWriter(pid, 'resource_access_policies'), 'the authenticated grant write must reach the held ACL lock')
        await actingContext.run({ userId: subject, tokenWorkspaceId: team.id,
          enterprisePrincipal: { kind: 'pat', tokenId: credential.id, workspaceId: team.id } },
        () => revokePersonalAccessToken(subject, team.id, { id: credential.id }))
        assert.ok((await pool.query('SELECT "revokedAt" FROM personal_access_tokens WHERE id=$1', [credential.id])).rows[0].revokedAt,
          'the production revocation writer committed before releasing the ACL lock')
        await blocker.query('COMMIT')
        const response = await pending
        assert.equal(response.status, 404, await response.clone().text())
        assert.deepEqual(await state(), before, 'a revoked in-flight request cannot create, replace or audit a grant')
      } finally {
        await blocker.query('ROLLBACK')
        blocker.release()
        if (pending) await pending
      }
    })
    await t.test('a grant holding the credential lease commits before a later revocation', async () => {
      const credential = await insertPat(subject, team.id, 'g03 grant first', allScopes)
      const blocker = await pool.connect()
      let pending: Promise<Response> | undefined
      let revocation: Promise<unknown> | undefined
      try {
        await blocker.query('BEGIN')
        await blocker.query(`SELECT "resourceId" FROM resource_access_grants WHERE "resourceKind"='thread'
          AND "resourceId"=$1 AND "subjectKind"='bot' AND "subjectId"=$2 FOR UPDATE`, [thread, recipient])
        const { rows: [{ pid }] } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        pending = put(credential.token, ['canReadContent', 'canSteer'])
        const writerPid = await blockedWriter(pid, 'insert into resource_access_grants')
        assert.ok(writerPid, 'the grant writer must reach persistence after its credential check')
        let revoked = false
        revocation = actingContext.run({ userId: subject, tokenWorkspaceId: team.id,
          enterprisePrincipal: { kind: 'pat', tokenId: credential.id, workspaceId: team.id } },
        () => revokePersonalAccessToken(subject, team.id, { id: credential.id })).then(result => { revoked = true; return result })
        assert.ok(await blockedWriter(writerPid, 'personal_access_tokens', () => revoked),
          'revocation must wait for the grant transaction holding its credential lease')
        assert.equal(revoked, false)
        await blocker.query('COMMIT')
        const response = await pending
        assert.equal(response.status, 200, await response.clone().text())
        await revocation
        assert.deepEqual((await state()).grants, [{ capabilities: ['canReadContent', 'canSteer'] }])
        assert.ok((await pool.query('SELECT "revokedAt" FROM personal_access_tokens WHERE id=$1', [credential.id])).rows[0].revokedAt)
      } finally {
        await blocker.query('ROLLBACK')
        blocker.release()
        await Promise.all([pending, revocation])
      }
    })

    for (const admissionChange of ['membership suspend', 'SCIM inactive', 'machine policy disabled'] as const) await t.test(`${admissionChange} defeats a grant write waiting on the resource lock`, async () => {
      const admissionRecipient = await seedBot(pool, team.id, owner)
      const credential = await insertPat(subject, team.id, `g03 concurrent ${admissionChange}`, allScopes)
      const before = await state(admissionRecipient)
      const blocker = await pool.connect()
      let pending: Promise<Response> | undefined
      const restoreAdmission = async () => {
        if (admissionChange === 'membership suspend') {
          await pool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "workspaceId"=$1 AND "userId"=$2`, [team.id, subject])
        } else if (admissionChange === 'machine policy disabled') {
          await pool.query('UPDATE enterprise_org_policy SET "allowMachineCredentials"=true WHERE "organizationId"=$1', [organizationId])
        } else {
          await pool.query('UPDATE enterprise_scim_user SET active=true WHERE "organizationId"=$1 AND "userId"=$2', [organizationId, subject])
        }
      }
      try {
        await blocker.query('BEGIN')
        await blocker.query(`SELECT id FROM resource_access_policies WHERE kind='thread' AND id=$1 FOR UPDATE`, [thread])
        const { rows: [{ pid }] } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        pending = put(credential.token, ['canReadContent'], admissionRecipient)
        assert.ok(await blockedWriter(pid, 'resource_access_policies'), 'the authenticated grant write must reach the held ACL lock')
        if (admissionChange === 'membership suspend') {
          await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [team.id, subject])
          assert.equal((await pool.query('SELECT status FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [team.id, subject])).rows[0]?.status, 'suspended',
            'membership revocation committed while the grant writer waited')
        } else if (admissionChange === 'machine policy disabled') {
          await pool.query('UPDATE enterprise_org_policy SET "allowMachineCredentials"=false WHERE "organizationId"=$1', [organizationId])
        } else {
          await pool.query('UPDATE enterprise_scim_user SET active=false WHERE "organizationId"=$1 AND "userId"=$2', [organizationId, subject])
          assert.equal((await pool.query('SELECT active FROM enterprise_scim_user WHERE "organizationId"=$1 AND "userId"=$2', [organizationId, subject])).rows[0]?.active, false,
            'SCIM revocation committed while the grant writer waited')
        }
        await blocker.query('COMMIT')
        const response = await pending
        assert.equal(response.status, 404, await response.clone().text())
        assert.deepEqual(await state(admissionRecipient), before, `${admissionChange}: an in-flight request cannot create or audit a grant`)
      } finally {
        await restoreAdmission()
        await blocker.query('ROLLBACK')
        blocker.release()
        if (pending) await pending
      }
    })

    await t.test('a committed PAT rotation defeats a grant write waiting on the resource lock', async () => {
      const rotationRecipient = await seedBot(pool, team.id, owner)
      const credential = await insertPat(subject, team.id, 'g03 concurrent rotation', allScopes)
      const before = await state(rotationRecipient)
      const blocker = await pool.connect()
      let pending: Promise<Response> | undefined
      try {
        await blocker.query('BEGIN')
        await blocker.query(`SELECT id FROM resource_access_policies WHERE kind='thread' AND id=$1 FOR UPDATE`, [thread])
        const { rows: [{ pid }] } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        pending = put(credential.token, ['canReadContent'], rotationRecipient)
        assert.ok(await blockedWriter(pid, 'resource_access_policies'), 'the authenticated grant write must reach the held ACL lock')
        const rotated = await actingContext.run({ userId: subject, tokenWorkspaceId: team.id,
          enterprisePrincipal: { kind: 'pat', tokenId: credential.id, workspaceId: team.id } },
        () => rotatePersonalAccessToken(subject, team.id, { id: credential.id }))
        assert.notEqual(rotated.token, credential.token, 'the production rotation committed while the old-secret grant writer waited')
        await blocker.query('COMMIT')
        const response = await pending
        assert.equal(response.status, 404, await response.clone().text())
        assert.deepEqual(await state(rotationRecipient), before, 'a rotated in-flight request cannot create or audit a grant')
      } finally {
        await blocker.query('ROLLBACK')
        blocker.release()
        if (pending) await pending
      }
    })
  })

  const sameUserCookie = await applicationCookie(subject)
  const unrelatedCookie = await applicationCookie(unrelated)
  for (const cookie of [sameUserCookie, unrelatedCookie]) {
    const response = await listThreads(pat.token, cookie)
    assert.equal(response.status, 200, await response.clone().text())
    assert.deepEqual(await response.json(), baselineBody, 'an ambient human cookie must not alter the PAT principal result')
  }
  const cookieOnly = await listThreads(null, sameUserCookie)
  assert.equal(cookieOnly.status, 401, 'a browser cookie alone never authenticates /api/v1')

  await pool.query(`UPDATE enterprise_org_policy SET "requireTwoFactor"=true,"twoFactorRequiredAt"=now()-interval '8 days',"twoFactorGraceDays"=7 WHERE "organizationId"=$1`, [organizationId])
  assert.equal((await listThreads()).status, 401, 'an organization two-factor requirement still applies to the machine credential account')
  await pool.query('UPDATE "user" SET "twoFactorEnabled"=true WHERE id=$1', [subject])
  await pool.query('INSERT INTO "twoFactor"(id,"userId",secret,"backupCodes",verified,"failedVerificationCount") VALUES($1,$2,$3,$4,true,0)', [randomUUID(), subject, 'g03-test-secret', '[]'])
  assert.equal((await listThreads()).status, 200, 'the verified machine principal retains the account enrollment proof')
  await pool.query('UPDATE enterprise_org_policy SET "requireTwoFactor"=false WHERE "organizationId"=$1', [organizationId])

  const writeCounts = async () => {
    const [versions, mutations, blobs] = await Promise.all([
      pool.query<{ count: string }>('SELECT count(*)::text AS count FROM drive_volume_versions WHERE "volumeId"=$1', [volumeId]),
      pool.query<{ count: string }>('SELECT count(*)::text AS count FROM drive_mutations WHERE "volumeId"=$1', [volumeId]),
      pool.query<{ count: string }>('SELECT count(*)::text AS count FROM drive_blobs WHERE "workspaceId"=$1', [team.id]),
    ])
    return { versions: versions.rows[0]!.count, mutations: mutations.rows[0]!.count, blobs: blobs.rows[0]!.count }
  }
  const expectWriteDenied = async (label: string, bearer: string, statuses: number[]) => {
    const before = await writeCounts()
    const response = await driveWrite(bearer, `denied-${label}.txt`, `g03-deny-${label}-${randomUUID()}`, written.headDigest)
    assert.ok(statuses.includes(response.status), `${label}: expected denial ${statuses}, got ${response.status}: ${await response.clone().text()}`)
    assert.deepEqual(await writeCounts(), before, `${label}: denial wrote Drive state`)
  }

  await pool.query('UPDATE enterprise_org_policy SET "allowMachineCredentials"=false WHERE "organizationId"=$1', [organizationId])
  await expectWriteDenied('machine-disabled', pat.token, [401])
  await pool.query('UPDATE enterprise_org_policy SET "allowMachineCredentials"=true WHERE "organizationId"=$1', [organizationId])

  await pool.query('UPDATE enterprise_scim_user SET active=false WHERE "organizationId"=$1 AND "userId"=$2', [organizationId, subject])
  await expectWriteDenied('scim-disabled', pat.token, [401])
  await pool.query('UPDATE enterprise_scim_user SET active=true WHERE "organizationId"=$1 AND "userId"=$2', [organizationId, subject])
  await pool.query('UPDATE enterprise_scim_user SET deleted=true WHERE "organizationId"=$1 AND "userId"=$2', [organizationId, subject])
  await expectWriteDenied('scim-deleted', pat.token, [401])
  await pool.query('UPDATE enterprise_scim_user SET deleted=false WHERE "organizationId"=$1 AND "userId"=$2', [organizationId, subject])

  await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [team.id, subject])
  await expectWriteDenied('membership-revoked', pat.token, [401])
  await pool.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2', [team.id, subject])

  await expectWriteDenied('revoked-pat', revokedPat.token, [401])
  await expectWriteDenied('cross-workspace', crossPat.token, [404])
  await expectWriteDenied('wrong-scope', wrongScopePat.token, [403])
})

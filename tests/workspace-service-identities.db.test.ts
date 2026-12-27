import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { serve } from 'srvx/node'
import { createApiHandler } from '../apps/api/src/application'
import { routes } from '../apps/api/generated/routes'
import { dbUrl, seedProject, seedTeam, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('registered service identity routes enforce a fresh Workspace admin through real TCP and PostgreSQL', { skip: !dbUrl }, async t => {
  const [{ pool }, { workspacePool }, tokens] = await Promise.all([
    import('../lib/db'), import('../lib/workspace-db'), import('../lib/tokens/store'),
  ])
  const owner = await seedUser(pool, 'identity-owner'), member = await seedUser(pool, 'identity-member')
  const tenants: string[] = []
  t.after(async () => {
    try {
      await pool.query('DELETE FROM workspace_projects WHERE "workspaceId"=ANY($1::uuid[])', [tenants])
      await pool.query('DELETE FROM resource_access_policies WHERE kind=\'project\' AND "workspaceId"=ANY($1::uuid[])', [tenants])
      await pool.query('DELETE FROM mikka_workspaces WHERE id=ANY($1::uuid[])', [tenants])
      await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[owner, member]])
    } finally { await Promise.all([pool.end(), workspacePool.end()]) }
  })
  const first = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }])
  tenants.push(first.id)
  const second = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  tenants.push(second.id)
  const admin = await tokens.createLegacyPersonalAccessToken(owner, first.id, { name: 'Service identity HTTP fixture' })
  const other = await tokens.createLegacyPersonalAccessToken(owner, second.id, { name: 'Other Workspace fixture' })
  const ordinary = await tokens.createLegacyPersonalAccessToken(member, first.id, { name: 'Member fixture' })

  const app = createApiHandler(routes)
  const runtime = serve({ manual: true, silent: true, gracefulShutdown: false, fetch: request => app.fetch(request) })
  const listener = createServer(runtime.node!.handler)
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  t.after(async () => {
    listener.closeAllConnections()
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
    await runtime.close()
  })
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  const request = async (credentials: string | Record<string, string>, workspaceId: string, method: string, suffix = '', body?: unknown) => {
    const response = await fetch(`${origin}/mikka/api/workspaces/${workspaceId}/service-identities${suffix}`, {
      method, headers: { ...(typeof credentials === 'string' ? { authorization: `Bearer ${credentials}` } : credentials), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json() }
  }
  const create = { requestId: randomUUID(), name: 'Deploy reporter' }
  const [one, two] = await Promise.all([request(admin.token, first.id, 'POST', '', create), request(admin.token, first.id, 'POST', '', create)])
  assert.equal(one.status, 200)
  assert.deepEqual(two, one)
  const identity = one.body
  assert.deepEqual(Object.keys(identity).sort(), ['enabled', 'id', 'name', 'revision', 'workspaceId'])
  assert.equal(identity.workspaceId, first.id)
  const item = `/${identity.id}`
  assert.deepEqual((await request(admin.token, first.id, 'GET')).body, { identities: [identity], nextCursor: null })
  assert.deepEqual((await request(admin.token, first.id, 'GET', `?after=${identity.id}`)).body.identities, [])
  assert.deepEqual((await request(admin.token, first.id, 'GET', item)).body, identity)
  assert.equal((await request(admin.token, first.id, 'POST', '', { ...create, name: 'Unrelated creation' })).status, 409)
  assert.equal((await request(ordinary.token, first.id, 'GET')).status, 403)
  assert.equal((await request(ordinary.token, first.id, 'PATCH', item, { action: 'disable', revision: 1 })).status, 403)
  assert.equal((await request(admin.token, second.id, 'GET', item)).status, 403)
  assert.equal((await request(other.token, second.id, 'GET', item)).status, 404)
  assert.equal((await request(other.token, second.id, 'PATCH', item, { action: 'rename', revision: 1, name: 'Other' })).status, 404)
  assert.equal((await request('mkp_invalid', first.id, 'GET')).status, 403)
  assert.deepEqual((await request(other.token, second.id, 'GET')).body.identities, [])

  const auth = await (await import('../lib/auth')).auth.$context
  const session = await auth.internalAdapter.createSession(owner)
  const signature = createHmac('sha256', auth.secret).update(session.token).digest('base64')
  const cookie = auth.authCookies.sessionToken.name + '=' + encodeURIComponent(session.token + '.' + signature)
  const changeName = { action: 'rename', revision: 1, name: 'Release reporter' }
  assert.deepEqual((await request({ cookie }, first.id, 'GET', item)).body, identity)
  assert.equal((await request({ cookie }, first.id, 'PATCH', item, changeName)).status, 403)
  assert.equal((await request({ cookie, origin: 'https://other.invalid' }, first.id, 'PATCH', item, changeName)).status, 403)
  const rename = await request({ cookie, origin }, first.id, 'PATCH', item, changeName)
  assert.equal(rename.body.name, 'Release reporter')
  assert.equal(rename.body.revision, 2)
  assert.equal((await request(admin.token, first.id, 'PATCH', item, { action: 'disable', revision: 1 })).status, 409)
  const disabled = await request(admin.token, first.id, 'PATCH', item, { action: 'disable', revision: 2 })
  assert.equal(disabled.body.enabled, false)
  assert.deepEqual(await request(admin.token, first.id, 'POST', '', create), disabled)
  assert.deepEqual(await request(admin.token, first.id, 'PATCH', item, { action: 'disable', revision: 3 }), disabled)
  const firstTeam = await seedTeam(pool, first.id, owner), otherTeam = await seedTeam(pool, second.id, owner)
  const project = await seedProject(pool, owner, [{ teamId: firstTeam.id, workspaceId: first.id }])
  const otherProject = await seedProject(pool, owner, [{ teamId: otherTeam.id, workspaceId: second.id }])
  const privateProject = await seedProject(pool, member, [{ teamId: firstTeam.id, workspaceId: first.id }])
  await pool.query("UPDATE resource_access_policies SET visibility='private' WHERE kind='project' AND id=$1", [privateProject])
  const projectEndpoint = item + '/projects'
  const assign = { expectedProjectIds: [], projectIds: [project], confirmExpansion: true }
  assert.equal((await request(admin.token, first.id, 'PUT', projectEndpoint, assign)).body.error.detail, 'service_identity_disabled')
  const restored = await request(admin.token, first.id, 'PATCH', item, { action: 'restore', revision: 3 })
  assert.deepEqual(restored.body, { ...rename.body, enabled: true, revision: 4 })
  assert.equal((await request(admin.token, first.id, 'PATCH', item, { action: 'restore', revision: 4, subscription: 'personal' })).status, 400)

  await t.test('the Project picker exposes manageable names only to a current Workspace admin', async () => {
    const options = projectEndpoint + '?view=choices'
    const response = await request({ cookie }, first.id, 'GET', options)
    assert.equal(response.status, 200)
    const { rows: visible } = await pool.query('SELECT id,name FROM workspace_projects WHERE id=$1', [project])
    assert.deepEqual(response.body, { projects: visible, nextCursor: null })
    assert.deepEqual((await request(admin.token, first.id, 'GET', options + '&after=' + project)).body.projects, [])
    assert.equal((await request(ordinary.token, first.id, 'GET', options)).status, 403)
    assert.equal((await request(other.token, second.id, 'GET', options)).status, 404)
  })

  await t.test('same-origin Members requests can rotate a secret once and cannot revoke a newer revision', async () => {
    const session = { cookie, origin }
    const created = await request(session, first.id, 'POST', '', { requestId: randomUUID(), name: 'Session reporter' })
    assert.equal(created.status, 200)
    assert.equal(created.body.workspaceId, first.id)
    const path = '/' + created.body.id
    const update = { action: 'rename', revision: created.body.revision, name: 'Renamed reporter' }
    const renamed = await request(session, first.id, 'PATCH', path, update)
    assert.equal(renamed.body.name, update.name)
    assert.deepEqual(await request({ cookie }, first.id, 'GET', path), renamed)
    const projects = path + '/projects'
    const choices = await request({ cookie }, first.id, 'GET', projects + '?view=choices')
    assert.deepEqual(choices.body.projects.map((row: { id: string }) => row.id), [project])
    const assignments = await request(session, first.id, 'PUT', projects, assign)
    assert.deepEqual(assignments, { status: 200, body: { projectIds: [project] } })
    assert.deepEqual(await request({ cookie }, first.id, 'GET', projects), assignments)
    const credential = path + '/credential'
    const rotate = { action: 'rotate', revision: renamed.body.revision, expiresAt: null }
    assert.equal((await request(session, first.id, 'POST', credential, { ...rotate, organizationId: randomUUID() })).status, 403)
    const issued = await request(session, first.id, 'POST', credential, rotate)
    assert.equal(issued.status, 200)
    assert.match(issued.body.token, /^mksvc_/)
    const { body: state } = await request({ cookie }, first.id, 'GET', credential)
    assert.equal(state.configured, true)
    assert.equal(Object.hasOwn(state, 'token'), false)
    const stale = await request(session, first.id, 'POST', credential, { action: 'revoke', revision: rotate.revision })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.error.detail, 'service_identity_changed')
    const revoked = await request(session, first.id, 'POST', credential, { action: 'revoke', revision: state.revision })
    assert.equal(revoked.body.configured, false)
  })

  await t.test('project assignment uses the canonical ACL and preserves other principals', async () => {
    const serviceAllowed = async (id: string, kind: string) => (await pool.query(
      "SELECT mikka_resource_acl_allowed('service',$1,$2,'project',$3,$4) AS allowed", [identity.id, first.id, id, kind],
    )).rows[0].allowed
    assert.equal(await serviceAllowed(project, 'canReadContent'), false)
    assert.deepEqual((await request(admin.token, first.id, 'GET', projectEndpoint)).body, { projectIds: [] })
    assert.equal((await request(admin.token, first.id, 'PUT', projectEndpoint, { ...assign, confirmExpansion: false })).status, 409)
    for (const unavailable of [otherProject, privateProject]) {
      assert.equal((await request(admin.token, first.id, 'PUT', projectEndpoint, { ...assign, projectIds: [project, unavailable] })).status, 404)
      assert.equal(await serviceAllowed(project, 'canReadContent'), false)
    }
    assert.equal((await request(ordinary.token, first.id, 'PUT', projectEndpoint, assign)).status, 403)
    const result = await request({ cookie, origin }, first.id, 'PUT', projectEndpoint, assign)
    assert.deepEqual(result, { status: 200, body: { projectIds: [project] } })
    assert.equal(await serviceAllowed(project, 'canReadContent'), true)
    assert.equal(await serviceAllowed(project, 'canUseCredential'), false)
    assert.equal(await serviceAllowed(project, 'canSteer'), false)
    assert.equal((await request(admin.token, first.id, 'PUT', projectEndpoint, assign)).status, 409)
    assert.deepEqual((await request(admin.token, first.id, 'GET', projectEndpoint)).body, { projectIds: [project] })
    await pool.query(`INSERT INTO resource_access_grants ("resourceKind","resourceId","subjectKind","subjectId",capabilities)
      VALUES ('project',$1,'account',$2,ARRAY['canReadContent'])`, [project, member])
    assert.deepEqual((await request(admin.token, first.id, 'PUT', projectEndpoint, { expectedProjectIds: [project], projectIds: [] })).body, { projectIds: [] })
    assert.equal(await serviceAllowed(project, 'canReadContent'), false)
    const { rows: retained } = await pool.query(`SELECT "subjectId" FROM resource_access_grants
      WHERE "resourceKind"='project' AND "resourceId"=$1 AND "subjectKind"='account'`, [project])
    assert.deepEqual(retained, [{ subjectId: member }])
    const { rows: events } = await pool.query(`SELECT action,"actorId" FROM resource_access_events WHERE "resourceKind"='project'
      AND "resourceId"=$1 AND source='service_project_assignment' AND detail->>'subjectId'=$2 ORDER BY revision`, [project, identity.id])
    assert.deepEqual(events, [{ action: 'grant_insert', actorId: owner }, { action: 'grant_delete', actorId: owner }])
  })

  await t.test('an archived Project cannot gain a service grant and its existing grant can be removed', async () => {
    const { setProjectArchive } = await import('../lib/project-lifecycle')
    const created = await request({ cookie, origin }, first.id, 'POST', '', { requestId: randomUUID(), name: 'Archive checks' })
    assert.equal(created.status, 200)
    const endpoint = `/${created.body.id}/projects`
    const candidate = await seedProject(pool, owner, [{ teamId: firstTeam.id, workspaceId: first.id }])
    const choices = await request({ cookie }, first.id, 'GET', endpoint + '?view=choices')
    assert.equal(choices.status, 200)
    assert.ok(choices.body.projects.some((entry: { id: string }) => entry.id === candidate))
    assert.equal((await request({ cookie, origin }, first.id, 'PUT', endpoint, assign)).status, 200)
    const archived = [candidate, project]
    for (const id of archived) await setProjectArchive(owner, first.id, { id, archived: true, message: 'Archive fixture' })
    try {
      const replacement = await request({ cookie, origin }, first.id, 'PUT', endpoint, {
        expectedProjectIds: [project], projectIds: [candidate], confirmExpansion: true,
      })
      assert.equal(replacement.status, 404)
      assert.deepEqual((await request({ cookie }, first.id, 'GET', endpoint)).body, { projectIds: [project] })
      const removal = await request({ cookie, origin }, first.id, 'PUT', endpoint, { expectedProjectIds: [project], projectIds: [] })
      assert.deepEqual(removal, { status: 200, body: { projectIds: [] } })
    } finally {
      for (const id of archived) await setProjectArchive(owner, first.id, { id, archived: false, message: 'Restore fixture' })
    }
  })

  await t.test('an organization-scoped key requires both administrators and expires with the original attachment', async t => {
    const orgRequest = async (method: string, suffix: string, body: object) => {
      const response = await fetch(origin + '/mikka/api/organizations' + suffix, {
        method, headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      assert.equal(response.status, 200)
      return response.json()
    }
    const firstOrg = (await orgRequest('POST', '', { name: 'Original key organization' })).id
    const otherOrg = (await orgRequest('POST', '', { name: 'Other key organization' })).id
    t.after(async () => {
      await pool.query('DELETE FROM mikka_organizations WHERE id=ANY($1::uuid[])', [[firstOrg, otherOrg]])
      await pool.query(`UPDATE mikka_workspace_members SET role='member' WHERE "workspaceId"=$1 AND "userId"=$2`, [first.id, member])
    })
    const attachment = (organizationId: string, method: string) => orgRequest(method, '/' + organizationId + '/workspaces', { workspaceId: first.id })
    await attachment(firstOrg, 'POST')
    const created = await request({ cookie, origin }, first.id, 'POST', '', { requestId: randomUUID(), name: 'Organization reporter' })
    assert.equal(created.status, 200)
    const resource = '/' + created.body.id
    const credential = resource + '/credential'
    assert.equal((await request({ cookie, origin }, first.id, 'PUT', resource + '/projects', assign)).status, 200)
    const scoped = { action: 'rotate', revision: 1, organizationId: firstOrg }
    const memberSession = await auth.internalAdapter.createSession(member)
    const memberSignature = createHmac('sha256', auth.secret).update(memberSession.token).digest('base64')
    const memberCookie = auth.authCookies.sessionToken.name + '=' + encodeURIComponent(memberSession.token + '.' + memberSignature)
    await pool.query(`UPDATE mikka_workspace_members SET role='admin' WHERE "workspaceId"=$1 AND "userId"=$2`, [first.id, member])
    assert.equal((await request({ cookie: memberCookie, origin }, first.id, 'POST', credential, scoped)).status, 403)
    await pool.query(`UPDATE mikka_workspace_members SET role='member' WHERE "workspaceId"=$1 AND "userId"=$2`, [first.id, member])
    await orgRequest('POST', '/' + firstOrg + '/members', { userId: member, role: 'admin' })
    assert.equal((await request({ cookie: memberCookie, origin }, first.id, 'POST', credential, scoped)).status, 403)
    assert.equal((await request(admin.token, first.id, 'POST', credential, scoped)).status, 403)
    assert.equal((await request({ cookie, origin }, first.id, 'POST', credential, { ...scoped, organizationId: otherOrg })).status, 403)

    const projectRead = async (token: string, suffix = '') => {
      const response = await fetch(origin + '/mikka/api/service-identity/projects' + suffix, { headers: { authorization: 'Bearer ' + token } })
      return response.status
    }
    const issued = await request({ cookie, origin }, first.id, 'POST', credential, scoped)
    assert.equal(issued.status, 200)
    assert.equal(issued.body.organizationId, firstOrg)
    const directory = async (organizationId: string, headers: Record<string, string>, suffix = '', input?: unknown) => {
      const response = await fetch(origin + '/mikka/api/organizations/' + organizationId + '/api-keys' + suffix, {
        method: input === undefined ? 'GET' : 'PATCH', headers: { 'content-type': 'application/json', ...headers },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      })
      return { status: response.status, body: await response.json() }
    }
    const listing = await directory(firstOrg, { cookie })
    const key = listing.body.keys[0]
    assert.ok(key.id !== created.body.id)
    assert.deepEqual(listing, { status: 200, body: { keys: [{ id: key.id, name: null, workspaceId: first.id,
      serviceIdentityId: created.body.id, serviceIdentityName: 'Organization reporter', expiresAt: null }], nextCursor: null } })
    const path = '/' + key.id
    await t.test('the app-only directory lists and names a single current credential under both live roles', async t => {
      const name = 'Nightly project report'
      assert.deepEqual((await directory(firstOrg, { cookie }, '?after=' + key.id)).body.keys, [])
      assert.equal((await directory(firstOrg, { cookie }, '?after=invalid')).status, 400)
      assert.deepEqual((await directory(otherOrg, { cookie })).body.keys, [])
      assert.equal((await directory(otherOrg, { cookie, origin }, path, { name })).status, 404)
      assert.deepEqual((await directory(firstOrg, { cookie: memberCookie })).body.keys, [])
      assert.equal((await directory(firstOrg, { cookie: memberCookie, origin }, path, { name })).status, 404)
      for (const [bearer, expectedStatus] of [[issued.body.token, 401], [admin.token, 403]] as const) {
        assert.equal((await directory(firstOrg, { cookie, authorization: 'Bearer ' + bearer })).status, expectedStatus)
        assert.equal((await directory(firstOrg, { cookie, origin, authorization: 'Bearer ' + bearer }, path, { name })).status, expectedStatus)
      }
      assert.equal((await directory(firstOrg, { cookie }, path, { name })).status, 403)
      assert.equal((await directory(firstOrg, { cookie, origin }, path, { name: '  ' })).status, 400)
      assert.equal((await directory(firstOrg, { cookie, origin }, path, { name, token: 'invalid' })).status, 400)
      const auditAdmin = await seedUser(pool, 'organization-only-auditor')
      t.after(async () => { await pool.query('DELETE FROM "user" WHERE id=$1', [auditAdmin]) })
      await orgRequest('POST', '/' + firstOrg + '/members', { userId: auditAdmin, role: 'admin' })
      const auditSession = await auth.internalAdapter.createSession(auditAdmin)
      const auditSignature = createHmac('sha256', auth.secret).update(auditSession.token).digest('base64')
      const auditCookie = auth.authCookies.sessionToken.name + '=' + encodeURIComponent(auditSession.token + '.' + auditSignature)
      assert.deepEqual((await directory(firstOrg, { cookie: auditCookie })).body.keys, [])
      type OrgEvent = { action: string; actorId: string; targetId: string | null; metadata: Record<string, unknown> }
      const readOrganizationAudit = async (view: 'summary' | 'export'): Promise<OrgEvent[]> => {
        const response = await fetch(origin + '/mikka/api/organizations/' + firstOrg + (view === 'export' ? '/audit-log' : ''), {
          method: view === 'export' ? 'POST' : 'GET', headers: { cookie: auditCookie, origin, 'content-type': 'application/json' },
          ...(view === 'export' && { body: '{}' }),
        })
        assert.equal(response.status, 200)
        const body = await response.json()
        if (view === 'export') {
          t.after(async () => { await pool.query('DELETE FROM mikka_organization_audit_exports WHERE id=$1 AND "organizationId"=$2', [body.manifest.id, firstOrg]) })
          return body.events
        }
        return body.audit
      }
      // The existing Organization audit already identifies attachments, independently of key issuance.
      const baseline = await readOrganizationAudit('summary')
      assert.ok(baseline.some(event => event.action === 'organization.workspace_attached' && event.targetId === first.id))
      assert.equal(baseline.some(event => event.targetId === key.id || event.targetId === created.body.id), false)
      assert.deepEqual(await directory(firstOrg, { cookie, origin }, path, { name }), { status: 200, body: { id: key.id, name } })
      assert.deepEqual((await directory(firstOrg, { cookie })).body.keys, [{ ...key, name }])
      assert.equal((await request({ cookie }, first.id, 'GET', credential)).body.revision, issued.body.revision)
      assert.equal(await projectRead(issued.body.token), 200)
      for (const view of ['summary', 'export'] as const) {
        const events = (await readOrganizationAudit(view)).filter(event => event.action === 'organization.api_key_renamed')
        assert.equal(events.length, 1)
        assert.equal(events[0].actorId, owner)
        assert.equal(events[0].targetId === null, true, 'the organization audit must omit the private key locator')
        assert.deepEqual(events[0].metadata, {})
      }

      await pool.query(`UPDATE mikka_workspace_members SET role='admin' WHERE "workspaceId"=$1 AND "userId"=$2`, [first.id, member])
      assert.deepEqual((await directory(firstOrg, { cookie: memberCookie })).body.keys, [{ ...key, name }])
      await orgRequest('PATCH', '/' + firstOrg + '/members', { userId: member, role: 'member' })
      assert.equal((await directory(firstOrg, { cookie: memberCookie })).status, 403)
      assert.equal((await directory(firstOrg, { cookie: memberCookie, origin }, path, { name })).status, 403)
      await orgRequest('PATCH', '/' + firstOrg + '/members', { userId: member, role: 'admin' })
      await pool.query(`UPDATE mikka_workspace_members SET role='member' WHERE "workspaceId"=$1 AND "userId"=$2`, [first.id, member])
      assert.deepEqual((await directory(firstOrg, { cookie: memberCookie })).body.keys, [])
      assert.equal((await directory(firstOrg, { cookie: memberCookie, origin }, path, { name })).status, 404)
    })
    const { rows: audit } = await pool.query(`SELECT payload->'metadata' AS metadata FROM workspace_audit_outbox
      WHERE "workspaceId"=$1 AND payload->>'targetId'=$2 AND payload->>'action'='service_identity.credential_rotated'`, [first.id, created.body.id])
    assert.deepEqual(audit, [{ metadata: { organizationId: firstOrg } }])
    assert.equal((await request({ cookie }, first.id, 'GET', credential)).body.organizationId, firstOrg)
    assert.equal(await projectRead(issued.body.token), 200)
    assert.equal(await projectRead(issued.body.token, '/' + project), 200)
    assert.equal(await projectRead(issued.body.token, '/' + privateProject), 404)

    await attachment(firstOrg, 'DELETE')
    assert.equal(await projectRead(issued.body.token), 401)
    assert.deepEqual((await directory(firstOrg, { cookie })).body.keys, [])
    const detached = await request({ cookie }, first.id, 'GET', credential)
    assert.equal(detached.body.configured, false)
    assert.equal(detached.body.revision, 3)
    await attachment(otherOrg, 'POST')
    assert.equal(await projectRead(issued.body.token, '/' + project), 401)
    await attachment(otherOrg, 'DELETE')
    await attachment(firstOrg, 'POST')
    assert.equal(await projectRead(issued.body.token), 401)
    const rebound = await request({ cookie, origin }, first.id, 'POST', credential, { ...scoped, revision: 3 })
    assert.equal(rebound.status, 200)
    assert.equal(await projectRead(rebound.body.token), 200)
    const [replacement] = (await directory(firstOrg, { cookie })).body.keys
    assert.notEqual(replacement.id, key.id)
    assert.equal(replacement.name, null)
    assert.equal((await directory(firstOrg, { cookie, origin }, path, { name: 'Stale attempt' })).status, 404)
    const workspaceOnly = await request({ cookie, origin }, first.id, 'POST', credential, { action: 'rotate', revision: 4 })
    assert.equal(workspaceOnly.status, 200)
    assert.equal(await projectRead(rebound.body.token), 401)
    assert.deepEqual((await directory(firstOrg, { cookie })).body.keys, [])
    assert.equal((await directory(firstOrg, { cookie, origin }, '/' + replacement.id, { name: 'Replaced key' })).status, 404)
    assert.equal((await request({ cookie }, first.id, 'GET', credential)).body.organizationId, undefined)
    await attachment(firstOrg, 'DELETE')
    assert.equal(await projectRead(workspaceOnly.body.token, '/' + project), 200)
    assert.equal((await request({ cookie, origin }, first.id, 'POST', credential, { action: 'revoke', revision: 5 })).status, 200)
    assert.equal(await projectRead(workspaceOnly.body.token), 401)
  })

  await t.test('an independent service bearer sees only explicit Projects and follows live revocation', async t => {
    const newIdentity = await request({ cookie, origin }, first.id, 'POST', '', { requestId: randomUUID(), name: 'Automation reader' })
    assert.equal(newIdentity.status, 200)
    const serviceId: string = newIdentity.body.id
    const resource = '/' + serviceId
    const credential = resource + '/credential'
    const serviceRead = async (headers: Record<string, string>, after?: string) => {
      const url = origin + '/mikka/api/service-identity/projects' + (after ? '?after=' + after : '')
      const response = await fetch(url, { headers })
      return { status: response.status, data: await response.json(), noStore: response.headers.get('cache-control')?.includes('no-store') }
    }
    const projectDetails = async (headers: Record<string, string>, projectId: string) => {
      const response = await fetch(origin + '/mikka/api/service-identity/projects/' + projectId, { headers })
      assert.match(response.headers.get('cache-control') ?? '', /no-store/)
      return { status: response.status, body: await response.json() }
    }
    const bearer = (token: string) => ({ authorization: 'Bearer ' + token })
    const rotate = (revision: number) => ({ action: 'rotate', revision })
    assert.equal((await serviceRead({ cookie })).status, 401)
    assert.equal((await serviceRead(bearer(admin.token))).status, 401)
    assert.equal((await request(admin.token, first.id, 'POST', credential, rotate(1))).status, 403)
    assert.equal((await request({ cookie }, first.id, 'POST', credential, rotate(1))).status, 403)
    assert.equal((await request({ cookie, origin }, second.id, 'POST', credential, rotate(1))).status, 404)
    const expired = await request({ cookie, origin }, first.id, 'POST', credential, { ...rotate(1), expiresAt: new Date(0).toISOString() })
    assert.equal(expired.status, 400)
    assert.equal(expired.body.error.detail, 'invalid_request')
    const issued = await request({ cookie, origin }, first.id, 'POST', credential, rotate(1))
    assert.equal(issued.status, 200)
    const firstKey: string = issued.body.token
    assert.ok(/^mksvc_[A-Za-z0-9_-]{43}$/.test(firstKey))
    const state = await request(admin.token, first.id, 'GET', credential)
    assert.equal(state.body.configured, true)
    assert.equal(state.body.revision, 2)
    assert.equal('token' in state.body, false)
    const stored = (await pool.query('SELECT "credentialHash" AS digest FROM mikka_workspace_service_identities WHERE id=$1', [serviceId])).rows[0]
    assert.ok(/^[a-f0-9]{64}$/.test(stored.digest))
    assert.ok(stored.digest !== firstKey)
    assert.equal((await request({ cookie, ...bearer(firstKey) }, first.id, 'GET', resource)).status, 401)
    assert.equal((await request({ cookie, origin, ...bearer(firstKey) }, first.id, 'POST', credential, rotate(2))).status, 401)
    assert.deepEqual((await serviceRead(bearer(firstKey))).data.projects, [])
    const grant = await request({ cookie, origin }, first.id, 'PUT', resource + '/projects', assign)
    assert.equal(grant.status, 200)
    const visible = await serviceRead(bearer(firstKey))
    assert.equal(visible.status, 200)
    assert.ok(visible.noStore)
    assert.deepEqual(visible.data, { workspaceId: first.id, serviceIdentityId: serviceId, projects: [{ id: project, name: 'P' }], nextCursor: null })
    const lowerCaseScheme = { authorization: 'bearer ' + firstKey }
    assert.deepEqual(await serviceRead(lowerCaseScheme), visible)
    assert.equal((await serviceRead({ authorization: firstKey })).status, 401)
    assert.equal((await serviceRead(bearer(firstKey.replace('mksvc_', 'MKSVC_')))).status, 401)
    assert.deepEqual((await serviceRead(bearer(firstKey), project)).data.projects, [])
    await t.test('service Project pagination fills the page with active, explicitly granted Projects', async () => {
      const { setProjectArchive } = await import('../lib/project-lifecycle')
      const ids = [project]
      for (let index = 0; index < 101; index++) {
        ids.push(await seedProject(pool, owner, [{ teamId: firstTeam.id, workspaceId: first.id }]))
      }
      ids.sort()
      const access = resource + '/projects'
      const scope = (expectedProjectIds: string[], projectIds: string[]) => ({ expectedProjectIds, projectIds, confirmExpansion: true })
      assert.equal((await request({ cookie, origin }, first.id, 'PUT', access, scope([project], ids))).status, 200)
      try {
        const archived = ids.filter(id => id !== project).slice(0, 2)
        for (const id of archived) await setProjectArchive(owner, first.id, { id, archived: true, message: 'Pagination fixture' })
        const allowed = ids.filter(id => !archived.includes(id))
        const firstPage = await serviceRead(bearer(firstKey))
        assert.equal(firstPage.status, 200)
        assert.equal(firstPage.data.projects.length, allowed.length)
        assert.deepEqual(firstPage.data.projects.map((row: { id: string }) => row.id), allowed)
        assert.equal(firstPage.data.nextCursor, null)
        const tail = await serviceRead(bearer(firstKey), allowed.at(-2))
        assert.deepEqual(tail.data.projects.map((row: { id: string }) => row.id), allowed.slice(-1))
        assert.equal(tail.data.nextCursor, null)
        await setProjectArchive(owner, first.id, { id: archived[0], archived: false, message: 'Restore fixture' })
        const active = ids.filter(id => id !== archived[1])
        const full = await serviceRead(bearer(firstKey))
        assert.deepEqual(full.data.projects.map((row: { id: string }) => row.id), active.slice(0, 100))
        assert.equal(full.data.nextCursor, active[99])
        const last = await serviceRead(bearer(firstKey), full.data.nextCursor)
        assert.deepEqual(last.data.projects.map((row: { id: string }) => row.id), active.slice(100))
        assert.equal(last.data.nextCursor, null)
      } finally {
        assert.equal((await request({ cookie, origin }, first.id, 'PUT', access, scope(ids, [project]))).status, 200)
      }
    })

    await t.test('the dedicated bearer reads only current, explicitly granted Project details', async () => {
      const fixture = await pool.query('UPDATE workspace_projects SET description=$2 WHERE id=$1 RETURNING name,description,"createdAt","updatedAt"', [project, 'Release notes'])
      await pool.query(`INSERT INTO workspace_project_repositories ("projectId","workspaceId","repositoryKey","baseBranch","isPrimary")
        VALUES ($1,$2,'v2/github.com/example/fixture','release',true), ($1,$2,'/local/legacy-fixture','internal',false),
          ($1,$2,'v2/file/localhost/unit-fixture','internal',false), ($1,$2,' V2/FILE/LOCALHOST/MIXED-CASE ','internal',false)`, [project, first.id])
      const normal = await projectDetails(bearer(firstKey), project)
      assert.equal(normal.status, 200)
      assert.deepEqual(await projectDetails({ authorization: 'bEaReR  ' + firstKey }, project), normal)
      const stored = fixture.rows[0]
      assert.deepEqual(normal.body, {
        id: project, name: stored.name, description: stored.description, visibility: 'shared',
        createdAt: stored.createdAt.toISOString(), updatedAt: stored.updatedAt.toISOString(),
        repositories: [{ repositoryKey: 'v2/github.com/example/fixture', baseBranch: 'release', isPrimary: true }],
      })
      const missing = await projectDetails(bearer(firstKey), randomUUID())
      assert.equal(missing.status, 404)
      for (const unavailable of [otherProject, privateProject]) assert.deepEqual(await projectDetails(bearer(firstKey), unavailable), missing)
      assert.equal((await projectDetails({ cookie }, project)).status, 401)
      assert.equal((await projectDetails(bearer(admin.token), project)).status, 401)
      const detailUrl = origin + '/mikka/api/service-identity/projects/' + project
      for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) {
        const refused = await fetch(detailUrl, { method, headers: bearer(firstKey) })
        assert.equal(refused.status, 401)
      }
      assert.equal((await fetch(detailUrl + '/environment', { headers: bearer(firstKey) })).status, 401)
      assert.equal((await projectDetails(bearer(firstKey), 'invalid-id')).status, 400)
      await pool.query(`UPDATE resource_access_policies SET "parentKind"='project',"parentId"=$1 WHERE kind='project' AND id=$2`, [privateProject, project])
      try { assert.deepEqual(await projectDetails(bearer(firstKey), project), missing) }
      finally { await pool.query(`UPDATE resource_access_policies SET "parentKind"=NULL,"parentId"=NULL WHERE kind='project' AND id=$1`, [project]) }
      await pool.query('UPDATE workspace_projects SET "archivedAt"=now() WHERE id=$1', [project])
      try { assert.deepEqual(await projectDetails(bearer(firstKey), project), missing) }
      finally { await pool.query('UPDATE workspace_projects SET "archivedAt"=NULL WHERE id=$1', [project]) }
    })
    const orgId = randomUUID()
    await pool.query('INSERT INTO mikka_organizations (id,name,"createdBy") VALUES ($1,$2,$3)', [orgId, 'Service fixture', owner])
    try {
      await pool.query('INSERT INTO mikka_organization_workspaces ("workspaceId","organizationId") VALUES ($1,$2)', [first.id, orgId])
      await pool.query('INSERT INTO enterprise_org_policy ("organizationId","enforceSso","allowMachineCredentials") VALUES ($1,true,false)', [orgId])
      assert.equal((await serviceRead(bearer(firstKey))).status, 401)
      assert.equal((await projectDetails(bearer(firstKey), project)).status, 401)
      await pool.query('UPDATE enterprise_org_policy SET "allowMachineCredentials"=true WHERE "organizationId"=$1', [orgId])
      assert.equal((await serviceRead(bearer(firstKey))).status, 200)
      assert.equal((await projectDetails(bearer(firstKey), project)).status, 200)
      await pool.query('UPDATE enterprise_org_policy SET "archivedAt"=now() WHERE "organizationId"=$1', [orgId])
      assert.equal((await serviceRead(bearer(firstKey))).status, 401)
      assert.equal((await projectDetails(bearer(firstKey), project)).status, 401)
    } finally {
      await pool.query('DELETE FROM enterprise_org_policy WHERE "organizationId"=$1', [orgId])
      await pool.query('DELETE FROM mikka_organizations WHERE id=$1', [orgId])
    }
    const rotated = await request({ cookie, origin }, first.id, 'POST', credential, rotate(2))
    assert.equal(rotated.status, 200)
    const secondKey: string = rotated.body.token
    assert.ok(secondKey && secondKey !== firstKey)
    assert.equal((await serviceRead(bearer(firstKey))).status, 401)
    assert.equal((await projectDetails(bearer(firstKey), project)).status, 401)
    assert.equal((await serviceRead(bearer(secondKey))).status, 200)
    assert.equal((await request({ cookie, origin }, first.id, 'POST', credential, rotate(2))).status, 409)
    await pool.query('UPDATE mikka_workspace_service_identities SET "credentialExpiresAt"=now()-interval \'1 second\' WHERE id=$1', [serviceId])
    assert.equal((await serviceRead(bearer(secondKey))).status, 401)
    const current = await request({ cookie, origin }, first.id, 'POST', credential, rotate(3))
    assert.equal(current.status, 200)
    assert.equal((await request(admin.token, first.id, 'PATCH', resource, { action: 'disable', revision: 4 })).status, 200)
    assert.equal((await serviceRead(bearer(current.body.token))).status, 401)
    assert.equal((await request(admin.token, first.id, 'PATCH', resource, { action: 'restore', revision: 5 })).status, 200)
    assert.equal((await serviceRead(bearer(current.body.token))).status, 401)
    const last = await request({ cookie, origin }, first.id, 'POST', credential, rotate(6))
    assert.equal(last.status, 200)
    assert.equal((await request(admin.token, first.id, 'PUT', resource + '/projects', { expectedProjectIds: [project], projectIds: [] })).status, 200)
    assert.deepEqual((await serviceRead(bearer(last.body.token))).data.projects, [])
    assert.equal((await projectDetails(bearer(last.body.token), project)).status, 404)
    assert.equal((await request(admin.token, first.id, 'POST', credential, { action: 'revoke', revision: 7 })).status, 200)
    assert.equal((await serviceRead(bearer(last.body.token))).status, 401)
    const events = await pool.query('SELECT payload FROM workspace_audit_outbox WHERE "workspaceId"=$1 AND payload->>\'targetId\'=$2', [first.id, serviceId])
    assert.ok(events.rows.some(row => row.payload.action === 'service_identity.credential_revoked'))
    assert.ok(events.rows.every(row => !JSON.stringify(row.payload).includes('mksvc_')))
  })

  const { rows } = await pool.query('SELECT payload FROM workspace_audit_outbox WHERE "workspaceId"=$1 AND payload->>\'targetId\'=$2 ORDER BY "createdAt",id', [first.id, identity.id])
  assert.deepEqual(rows.map(row => row.payload.action), ['service_identity.created','service_identity.renamed','service_identity.disabled','service_identity.restored'])
  assert.ok(rows.every(row => row.payload.actorId === owner && row.payload.targetType === 'service_identity'))
  await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [first.id, owner])
  assert.equal((await request(admin.token, first.id, 'GET', item)).status, 403)
  assert.equal((await request({ cookie }, first.id, 'GET', item)).status, 403)
})

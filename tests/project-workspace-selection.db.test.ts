import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { OFFICIAL_WEB_URL } from '../lib/web-connection/policy'
import { WORKSPACE_SELECTION_HEADER } from '../lib/workspace-selection'
import { withBasePath } from '../lib/base-path'
import { decode, encode } from '../lib/desktop-rpc/wire'
import { WORKSPACE_NAME } from '../lib/workspace-defaults'
import { seedFixtureWorkspace } from './helpers/task-workspace'
import { signInFixtureUser, startWorkspaceSelectionServer, workspaceSelectionDatabases } from './support/workspace-selection-http'

const { appUrl, workspaceUrl, enabled } = workspaceSelectionDatabases('Project Workspace HTTP tests require loopback *_e2e application and Workspace databases')
const officialOrigin = new URL(OFFICIAL_WEB_URL).origin

type Project = { id: string; revision: number; userId: string }
type ProjectEvent = { id: string; projectId: string; userId: string }
type ProjectTeam = { projectId: string; teamId: string; workspaceId: string }
type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string }

test('registered Project RPC reads and writes stay inside a native human session\'s selected Workspace', { skip: !enabled }, async t => {
  // Reuse the API build's framework adapters. Auth, registry/actions, request
  // Workspace selection, resource ACLs and both PostgreSQL pools remain real.
  const harness = await startWorkspaceSelectionServer({ appUrl, workspaceUrl })
  const { origin } = harness
  const { pool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { auth } = await import('../lib/auth')
  const users: string[] = [], tenants: string[] = []
  try {
    await harness.mountRoutes(
      ['/api/auth/[...all]', '/api/desktop/rpc', '/api/workspace'],
      headers => auth.api.getSession({ headers, query: { disableCookieCache: true } }),
    )

    const userId = `project-workspace-${randomUUID()}`
    users.push(userId)
    const { token } = await signInFixtureUser(origin, pool, auth, userId)
    const personal = await seedFixtureWorkspace(workspacePool, userId)
    tenants.push(personal)
    const alpha = await seedFixtureWorkspace(workspacePool, userId, 'team')
    tenants.push(alpha)
    const beta = await seedFixtureWorkspace(workspacePool, userId, 'team')
    tenants.push(beta)

    let selectedWorkspace: string | undefined
    const request = (path: string, body?: unknown) => fetch(`${origin}${withBasePath(path)}`, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { origin: officialOrigin, authorization: `Bearer ${token}`, 'content-type': 'application/json',
        'x-mikka-desktop-protocol': '1', 'x-mikka-locale': 'en',
        ...(selectedWorkspace === undefined ? {} : { [WORKSPACE_SELECTION_HEADER]: selectedWorkspace }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    async function rpc<T>(action: string, args: unknown[]) {
      const response = await request('/api/desktop/rpc', { version: 1, action, args: encode(args) })
      const body = await response.json() as { ok: boolean; result?: unknown; error?: { code: string } }
      return { response, ok: body.ok, result: body.ok ? decode(body.result) as T : undefined, error: body.error }
    }
    async function switchTo(workspaceId: string) {
      const switched = await rpc<ActionResult<{ workspaceId: string }>>('workspace.switchWorkspace', [workspaceId])
      assert.equal(switched.response.status, 200); assert.equal(switched.ok, true)
      assert.equal(switched.result?.ok, true)
      assert.equal(switched.response.headers.get(WORKSPACE_SELECTION_HEADER), workspaceId)
      selectedWorkspace = switched.response.headers.get(WORKSPACE_SELECTION_HEADER)!
      const context = await request('/api/workspace')
      assert.equal(context.status, 200)
      assert.equal((await context.json()).workspace.id, workspaceId, 'canonical context confirms this request selection')
    }

    await switchTo(beta)
    const created = await rpc<{ project?: Project; error?: string }>('projects.saveProject', [{
      name: 'Selected Workspace Project fixture', summary: '', description: '', status: 'planned',
      priority: 'none', lead: '', team: WORKSPACE_NAME, startDate: '', targetDate: '',
    }])
    assert.equal(created.response.status, 200); assert.equal(created.ok, true)
    assert.ok(created.result?.project, 'the real Project action creates the B fixture and its resource ACL')
    const project = created.result.project
    const team = await rpc<ActionResult<{ id: string }>>('teams.saveTeam', [{
      workspaceId: beta, name: 'Selected Workspace Team fixture', identifier: 'PRJ', description: '',
    }])
    assert.equal(team.response.status, 200); assert.equal(team.ok, true)
    assert.ok(team.result?.ok, 'the real Team action creates the B fixture')
    const teamId = team.result.data.id
    const linked = await rpc<ActionResult<Project>>('team-relations.setProjectTeams', [{
      projectId: project.id, revision: project.revision, teamIds: [teamId], primaryTeamId: teamId,
    }])
    assert.equal(linked.response.status, 200); assert.equal(linked.ok, true)
    assert.ok(linked.result?.ok, 'link the B Team through the actual registered action')

    const snapshot = async () => ({
      project: (await workspacePool.query('SELECT id,revision,"issueIds" FROM workspace_projects WHERE id=$1', [project.id])).rows,
      events: (await workspacePool.query('SELECT id,"projectId",message FROM workspace_project_events WHERE "projectId"=$1 ORDER BY id', [project.id])).rows,
      links: (await workspacePool.query('SELECT "projectId","teamId","workspaceId","isPrimary" FROM mikka_team_projects WHERE "projectId"=$1 ORDER BY "teamId"', [project.id])).rows,
    })
    const before = await snapshot()
    assert.ok(before.events.length > 0)

    await t.test('selecting A does not reveal B Project events even when the human belongs to both', async () => {
      await switchTo(alpha)
      const listed = await rpc<Project[]>('projects.listProjects', [])
      assert.equal(listed.response.status, 200); assert.equal(listed.ok, true)
      assert.deepEqual(listed.result, [], 'the existing Project list already honors selected A')
      const events = await rpc<ProjectEvent[]>('projects.listProjectEvents', [project.id])
      if (events.ok) {
        assert.equal(events.response.status, 200)
        assert.deepEqual(events.result, [], 'a B Project id must not reveal its events in A')
      } else {
        // Preserve the current missing-Project error contract; this test does
        // not require a new HTTP status design. The B control below must work.
        const expectedCode = new Map<number, string>([
          [400, 'projectNotFound'], [403, 'workspaceAccessDenied'], [500, 'desktop_rpc_failed'],
        ]).get(events.response.status)
        assert.ok(expectedCode, 'use an existing native Project denial status')
        assert.equal(events.error?.code, expectedCode, 'preserve the actual native RPC status/code pairing')
      }
    })
    await t.test('selecting A omits B Project Team links for the same native session', async () => {
      await switchTo(alpha)
      const links = await rpc<ProjectTeam[]>('team-relations.listProjectTeams', [])
      assert.equal(links.response.status, 200); assert.equal(links.ok, true)
      assert.deepEqual(links.result, [], 'a same-user membership in B does not select B')
    })
    const revision = Number(before.project[0].revision)
    const fullProjectInput = { id: project.id, revision, name: 'Cross-Workspace mutation must be refused',
      summary: '', description: '', status: 'planned', priority: 'none', lead: '', team: WORKSPACE_NAME,
      startDate: '', targetDate: '' }
    const writes: Array<{ action: string; input: unknown }> = [
      { action: 'projects.saveProject', input: fullProjectInput },
      { action: 'projects.updateProjectProperties', input: { id: project.id, revision, changes: { name: fullProjectInput.name } } },
      { action: 'team-relations.setProjectTeams', input: { projectId: project.id, revision, teamIds: [teamId], primaryTeamId: teamId } },
    ]
    for (const { action, input } of writes) await t.test(`selected A cannot write B through ${action}`, async () => {
      await switchTo(alpha)
      const result = await rpc<{ project?: Project; error?: string } | ActionResult<Project>>(action, [input])
      if (result.ok) {
        assert.equal(result.response.status, 200)
        assert.ok(result.result && ('error' in result.result && typeof result.result.error === 'string')
          && !('project' in result.result) && !('ok' in result.result && result.result.ok), 'the existing action returns an explicit denial')
      } else {
        const expectedCode = new Map<number, string>([[400, 'issueNotFound'], [403, 'workspaceAccessDenied']]).get(result.response.status)
        assert.ok(expectedCode, 'deny with an existing typed authorization error, not an internal failure')
        assert.equal(result.error?.code, expectedCode)
      }
      assert.deepEqual(await snapshot(), before, 'cross-Workspace writes leave revisions, events and Team links unchanged')
    })
    await t.test('the retired bulk Project writer is unavailable to an authorized human in either Workspace', async () => {
      for (const workspaceId of [alpha, beta]) {
        await switchTo(workspaceId)
        const result = await rpc('projects.setProjectIssues', [{ id: project.id, revision, issueIds: [] }])
        assert.equal(result.response.status, 404)
        assert.equal(result.ok, false)
        assert.equal(result.error?.code, 'desktop_rpc_action_unknown')
      }
      assert.deepEqual(await snapshot(), before, 'retirement leaves Project relations, revisions and history unchanged')
    })
    await t.test('switching that session to B returns its actual Project, events and Team link', async () => {
      await switchTo(beta)
      const listed = await rpc<Project[]>('projects.listProjects', [])
      assert.equal(listed.response.status, 200); assert.equal(listed.ok, true)
      assert.deepEqual(listed.result?.map(item => item.id), [project.id])
      const events = await rpc<ProjectEvent[]>('projects.listProjectEvents', [project.id])
      assert.equal(events.response.status, 200); assert.equal(events.ok, true)
      assert.ok(events.result?.length)
      assert.ok(events.result.every(event => event.projectId === project.id && event.userId === userId))
      const links = await rpc<ProjectTeam[]>('team-relations.listProjectTeams', [])
      assert.equal(links.response.status, 200); assert.equal(links.ok, true)
      assert.deepEqual(links.result?.map(link => ({ projectId: link.projectId, teamId: link.teamId, workspaceId: link.workspaceId })),
        [{ projectId: project.id, teamId, workspaceId: beta }])
    })
    await t.test('the selected-Workspace reads do not change Project revisions, events or links', async () => {
      assert.deepEqual(await snapshot(), before)
    })
    await t.test('the same valid write inputs succeed after the human selects B', async () => {
      await switchTo(beta)
      let nextRevision = revision
      for (const { action, input } of writes) {
        const result = await rpc<{ project?: Project; error?: string } | ActionResult<Project>>(action, [{ ...input as object, revision: nextRevision }])
        assert.equal(result.response.status, 200)
        assert.equal(result.ok, true)
        assert.ok(result.result)
        const saved = 'ok' in result.result ? result.result.ok ? result.result.data : undefined : result.result.project
        assert.equal(saved?.id, project.id, 'the exact action and input succeed only in the selected tenant')
        assert.equal(saved?.revision, nextRevision + 1)
        nextRevision += 1
      }
    })
  } finally {
    await harness.close({
      pool,
      workspacePool,
      async cleanupRows() {
        // Only this random fixture's rows in guarded disposable databases.
        await workspacePool.query('DELETE FROM mikka_team_projects WHERE "userId"=ANY($1::text[])', [users])
        await workspacePool.query('DELETE FROM workspace_project_events WHERE "userId"=ANY($1::text[])', [users])
        await workspacePool.query('DELETE FROM workspace_projects WHERE "userId"=ANY($1::text[])', [users])
        await workspacePool.query('DELETE FROM mikka_team_members WHERE "userId"=ANY($1::text[])', [users])
        await workspacePool.query('DELETE FROM mikka_teams WHERE "workspaceId"=ANY($1::uuid[])', [tenants])
        await pool.query("DELETE FROM resource_access_policies WHERE kind='project' AND \"ownerId\"=ANY($1::text[])", [users])
        // Immutable resource_access_events remain in this disposable database
        // until its lifecycle ends; never disable their audit trigger.
        await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users])
        await workspacePool.query('DELETE FROM mikka_workspaces WHERE id=ANY($1::uuid[])', [tenants])
      },
    })
  }
})


import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { OFFICIAL_WEB_URL } from '../lib/web-connection/policy'
import { WORKSPACE_SELECTION_HEADER } from '../lib/workspace-selection'
import { withBasePath } from '../lib/base-path'
import { decode, encode } from '../lib/desktop-rpc/wire'
import { seedFixtureWorkspace } from './helpers/task-workspace'
import { seedProjectPolicy } from './helpers/run-project-resources'
import { signInFixtureUser, startWorkspaceSelectionServer, workspaceSelectionDatabases } from './support/workspace-selection-http'

const { appUrl, workspaceUrl, enabled } = workspaceSelectionDatabases('Project Workspace HTTP tests require loopback *_e2e application and Workspace databases')
const officialOrigin = new URL(OFFICIAL_WEB_URL).origin

type Project = { id: string; revision: number; userId: string }
type ProjectTeam = { projectId: string; teamId: string; workspaceId: string }
type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string }

test('registered Project/Team RPC reads and writes stay inside a native human session\'s selected Workspace and retired Project RPCs return 404', { skip: !enabled }, async t => {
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
    const projectId = randomUUID()
    await workspacePool.query(`INSERT INTO workspace_projects(id,"userId","workspaceId",name,summary,description,status,priority,lead,team,"startDate","targetDate","issueIds",revision)
      VALUES($1,$2,$3,'Selected Workspace Project fixture','','','planned','none','','Mikka','','','[]',1)`, [projectId, userId, beta])
    await seedProjectPolicy(pool, userId, projectId, beta)
    const project: Project = { id: projectId, revision: 1, userId }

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

    await t.test('selecting A omits B Projects and Team links for the same native session', async () => {
      await switchTo(alpha)
      const listed = await rpc<Project[]>('projects.listWorkspaceProjects', [alpha])
      assert.equal(listed.response.status, 200); assert.equal(listed.ok, true)
      assert.deepEqual(listed.result, [], 'the frozen Project list honors explicit workspace A')
      const links = await rpc<ProjectTeam[]>('team-relations.listProjectTeams', [])
      assert.equal(links.response.status, 200); assert.equal(links.ok, true)
      assert.deepEqual(links.result, [], 'a same-user membership in B does not select B')
    })

    const revision = Number(before.project[0].revision)
    await t.test('selected A cannot write B through team-relations.setProjectTeams', async () => {
      await switchTo(alpha)
      const result = await rpc<ActionResult<Project>>('team-relations.setProjectTeams', [{ projectId: project.id, revision, teamIds: [teamId], primaryTeamId: teamId }])
      if (result.ok) {
        assert.equal(result.response.status, 200)
        assert.ok(result.result && 'error' in result.result && typeof result.result.error === 'string' && !('ok' in result.result && result.result.ok),
          'the existing action returns an explicit denial')
      } else {
        const expectedCode = new Map<number, string>([[400, 'issueNotFound'], [403, 'workspaceAccessDenied']]).get(result.response.status)
        assert.ok(expectedCode, 'deny with an existing typed authorization error, not an internal failure')
        assert.equal(result.error?.code, expectedCode)
      }
      assert.deepEqual(await snapshot(), before, 'cross-Workspace writes leave revisions, events and Team links unchanged')
    })

    await t.test('all retired Project RPC actions return 404 desktop_rpc_action_unknown in either Workspace', async () => {
      const retiredActions = [
        'projects.listProjects', 'projects.saveProject', 'projects.updateProjectProperties',
        'projects.moveIssueToProject', 'projects.listProjectEvents', 'projects.getProjectLifecycleImpact',
        'projects.archiveProject', 'projects.restoreProject', 'projects.deleteProject', 'projects.setProjectIssues',
      ]
      for (const workspaceId of [alpha, beta]) {
        await switchTo(workspaceId)
        for (const action of retiredActions) {
          const result = await rpc(action, [])
          assert.equal(result.response.status, 404, action)
          assert.equal(result.ok, false, action)
          assert.equal(result.error?.code, 'desktop_rpc_action_unknown', action)
        }
      }
      assert.deepEqual(await snapshot(), before, 'retirement leaves Project relations, revisions and history unchanged')
    })

    await t.test('switching that session to B returns its actual Project and Team link', async () => {
      await switchTo(beta)
      const listed = await rpc<Project[]>('projects.listWorkspaceProjects', [beta])
      assert.equal(listed.response.status, 200); assert.equal(listed.ok, true)
      assert.deepEqual(listed.result?.map(item => item.id), [project.id])
      const links = await rpc<ProjectTeam[]>('team-relations.listProjectTeams', [])
      assert.equal(links.response.status, 200); assert.equal(links.ok, true)
      assert.deepEqual(links.result?.map(link => ({ projectId: link.projectId, teamId: link.teamId, workspaceId: link.workspaceId })),
        [{ projectId: project.id, teamId, workspaceId: beta }])
    })

    await t.test('the selected-Workspace reads do not change Project revisions, events or links', async () => {
      assert.deepEqual(await snapshot(), before)
    })

    await t.test('the same valid team-relations write succeeds after the human selects B', async () => {
      await switchTo(beta)
      const result = await rpc<ActionResult<Project>>('team-relations.setProjectTeams', [{ projectId: project.id, revision, teamIds: [teamId], primaryTeamId: teamId }])
      assert.equal(result.response.status, 200)
      assert.equal(result.ok, true)
      assert.ok(result.result?.ok)
      assert.equal(result.result.data.id, project.id, 'the exact action and input succeed only in the selected tenant')
      assert.equal(result.result.data.revision, revision + 1)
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


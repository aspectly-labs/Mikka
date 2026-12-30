// Shared fixture for the workspace settings DB suites: a throwaway local
// Postgres (both database targets on one URL) and seed helpers.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { and, eq, sql } from 'drizzle-orm'
import { workspaceMembers } from '../../lib/db/workspace-schema'
import { agentRuns } from '../../lib/db/schema'
import { registeredTask } from '../helpers/registered-task'

export const dbUrl = process.env.E2E_DATABASE_URL
if (dbUrl) {
  const target = new URL(dbUrl)
  if (target.hostname !== '127.0.0.1' || !target.pathname.endsWith('_e2e') || process.env.MIKKA_DATABASE_URL !== dbUrl || process.env.DATABASE_URL !== dbUrl) {
    throw new Error('Workspace settings DB tests require an isolated local *_e2e database for every target')
  }
}
if (!dbUrl && process.env.REQUIRE_DB === '1') throw new Error('Workspace settings DB tests cannot skip in required CI')

export async function seedUser(pool: Pool, label: string) {
  const id = `${label}-${randomUUID()}`
  await pool.query('insert into "user" (id,name,email,"emailVerified","createdAt","updatedAt") values ($1,$2,$3,true,now(),now())', [id, label, `${id}@example.invalid`])
  return id
}

export async function seedWorkspace(pool: Pool, ownerId: string, members: Array<{ userId: string; role: 'admin' | 'member'; status?: 'active' | 'suspended' }>, name = `WS ${randomUUID().slice(0, 6)}`) {
  const id = randomUUID()
  const slug = `ws-${id.slice(0, 8)}`
  await pool.query('insert into mikka_workspaces (id,"userId",name,slug) values ($1,$2,$3,$4)', [id, ownerId, name, slug])
  for (const member of members) {
    await pool.query('insert into mikka_workspace_members ("workspaceId","userId",name,email,role,status) values ($1,$2,$3,$4,$5,$6)', [id, member.userId, member.userId, `${member.userId}@example.invalid`, member.role, member.status ?? 'active'])
  }
  return { id, name, slug }
}

export async function updateMemberAs(actorId: string, input: Parameters<typeof import('../../app/actions/workspace').updateWorkspaceMember>[0]) {
  const { createRequestScope, runRequestScope } = await import('../../apps/api/src/context')
  const { actAs } = await import('../../lib/acting-user')
  const { updateWorkspaceMember } = await import('../../app/actions/workspace')
  const scope = createRequestScope(new Request('https://mikka.test/api/desktop/rpc'))
  try { return await runRequestScope(scope, () => actAs(actorId, () => updateWorkspaceMember(input))) }
  finally { await scope.after.finish() }
}

/** Historical row absence is distinct from suspension. Never run product side effects here. */
export async function seedAbsentMembership(pool: Pool, workspaceId: string, userId: string) {
  const deleted = await drizzle(pool).delete(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
  assert.equal(deleted.rowCount, 1)
}

export async function seedBot(pool: Pool, workspaceId: string, ownerId: string, name = `Bot ${randomUUID().slice(0, 6)}`) {
  const id = randomUUID()
  await pool.query('insert into bots (id,"ownerId","workspaceId",name) values ($1,$2,$3,$4)', [id, ownerId, workspaceId, name])
  return id
}

/** A Bot admitted to a new Work Thread needs a real Environment in the same Workspace.
 * Keep seedBot for deliberate legacy/unbound fixtures. */
export async function seedBoundBot(pool: Pool, workspaceId: string, ownerId: string, options: {
  id?: string; name?: string; environmentId?: string; workspacePool?: Pool
} = {}) {
  const id = options.id ?? randomUUID()
  const environmentId = options.environmentId ?? randomUUID()
  if (!options.environmentId) {
    await (options.workspacePool ?? pool).query(`INSERT INTO workspace_environments
      (id,"workspaceId",name,configuration,"createdBy","updatedBy") VALUES($1,$2,$3,'{}',$4,$4)`,
      [environmentId, workspaceId, `Bot fixture Environment ${environmentId.slice(0, 8)}`, ownerId])
  }
  const [{ drizzle }, { bots }] = await Promise.all([import('drizzle-orm/node-postgres'), import('../../lib/db/schema')])
  await drizzle(pool).insert(bots).values({ id, ownerId, workspaceId, name: options.name ?? `Bot ${id.slice(0, 8)}`, environmentId })
  return id
}

export async function seedAgent(pool: Pool, userId: string, harness = 'codex') {
  const id = randomUUID()
  await pool.query('insert into agents (id,"userId",harness,name) values ($1,$2,$3,$4)', [id, userId, harness, `agent-${id.slice(0, 8)}`])
  return id
}

type RunFixture = Omit<typeof agentRuns.$inferInsert, 'id' | 'status' | 'workspaceId'> & { id?: string; status?: string; workspaceId?: string }

export async function seedRun(pool: Pool, input: RunFixture) {
  const id = input.id ?? randomUUID()
  const workspaceId = input.workspaceId ?? (!input.botId && !input.issueId ? await seedPersonalWorkspace(pool, input.userId) : null)
  await drizzle(pool).insert(agentRuns).values({ ...input, id, workspaceId, status: sql`${input.status ?? 'succeeded'}` })
  return id
}

/** Normal work uses the same persisted identity as dispatch. */
export async function seedWorkRun(pool: Pool, input: RunFixture & { workspaceId: string }) {
  const { admitWorkThread } = await import('../../lib/threads/store')
  const threadId = input.threadId ?? await admitWorkThread(drizzle(pool), {
    workspaceId: input.workspaceId, ownerId: input.userId, issueId: input.issueId ?? null,
    botId: input.botId ?? null, environmentId: null,
  })
  return seedRun(pool, { ...input, threadId })
}

/** Fixtures explicitly default to a personal tenant; production never backfills by creator. */
export async function seedPersonalWorkspace(pool: Pool, userId: string) {
  const existing = (await pool.query<{ id: string }>('select id from mikka_workspaces where "userId"=$1 and kind=\'personal\'', [userId])).rows[0]
  if (existing) return existing.id
  const id = randomUUID()
  await pool.query('insert into mikka_workspaces (id,"userId",name,slug,kind) values ($1,$2,\'Personal\',$3,\'personal\')', [id, userId, `personal-${id}`])
  await pool.query('insert into mikka_workspace_members ("workspaceId","userId",name,email,role,status) values ($1,$2,$2,$3,\'admin\',\'active\')', [id, userId, `${userId}@example.invalid`])
  return id
}

export async function seedIssue(pool: Pool, userId: string, workspaceId?: string, options: { registered?: boolean } = {}) {
  const id = randomUUID()
  const tenant = workspaceId ?? await seedPersonalWorkspace(pool, userId)
  const insert = (client: Pick<Pool, 'query'>) => client.query(`insert into issues (id,"userId","workspaceId","ownershipState",scope,"linearSyncPolicy","linearSyncBlocked",title,content,status,priority)
    select $1,$2,w.id,'bound',case when w.kind='personal' then 'personal' else 'workspace' end,'disabled',true,'Task','{"type":"doc"}','todo','normal' from mikka_workspaces w where w.id=$3`, [id, userId, tenant])
  // Legacy/rollback fixtures may intentionally own uncommitted Workspace rows
  // on this same connection. Only normal committed creation opts into the
  // production WS-first registration boundary; it cannot borrow those rows.
  if (options.registered) await registeredTask(pool, userId, tenant, id, insert)
  else await insert(pool)
  return id
}

export async function seedTeam(pool: Pool, workspaceId: string, ownerId: string, name = `Team ${randomUUID().slice(0, 6)}`) {
  const id = randomUUID()
  const identifier = `T${randomUUID().replaceAll('-', '').slice(0, 6).toUpperCase().replace(/[^A-Z0-9]/g, 'A')}`
  await pool.query('insert into mikka_teams (id,"workspaceId","userId",name,identifier) values ($1,$2,$3,$4,$5)', [id, workspaceId, ownerId, name, identifier])
  await pool.query('insert into mikka_team_members ("teamId","userId",role) values ($1,$2,\'owner\')', [id, ownerId])
  return { id, name }
}

export async function seedTeamIssue(pool: Pool, workspaceId: string, teamId: string, userId: string) {
  const issueId = await seedIssue(pool, userId, workspaceId)
  await pool.query('insert into mikka_team_issues ("issueId","teamId","workspaceId","userId") values ($1,$2,$3,$4)', [issueId, teamId, workspaceId, userId])
  return issueId
}

export async function seedProject(pool: Pool, userId: string, links: Array<{ teamId: string; workspaceId: string }>) {
  const id = randomUUID()
  const workspaceId = links[0]?.workspaceId ?? await seedPersonalWorkspace(pool, userId)
  if (links.some(link => link.workspaceId !== workspaceId)) throw new Error('Project fixture cannot cross workspaces')
  await pool.query(`insert into workspace_projects (id,"userId","workspaceId",name,summary,description,status,priority,lead,team,"startDate","targetDate","issueIds",revision) values ($1,$2,$3,'P','','','planned','none','','','','','[]',1)`, [id, userId, workspaceId])
  for (const link of links) await pool.query('insert into mikka_team_projects ("projectId","teamId","workspaceId","userId") values ($1,$2,$3,$4)', [id, link.teamId, link.workspaceId, userId])
  await pool.query(`insert into resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
    values('project',$1,$2,$3,$4,'created')`, [id, workspaceId, userId, !workspaceId ? 'quarantined' : links.length ? 'shared' : 'private'])
  return id
}


/** Canonical relation fixtures; no production write to the retired JSON cache. */
export async function seedProjectTasks(pool: Pool, projectId: string, issueIds: string[]) {
  await pool.query('delete from workspace_project_tasks where "projectId"=$1', [projectId])
  for (const issueId of issueIds) await pool.query(`insert into workspace_project_tasks("projectId","issueId","workspaceId")
    select p.id,i.id,p."workspaceId" from workspace_projects p join issues i on i.id=$2 and i."workspaceId"=p."workspaceId" and i."ownershipState"='bound' where p.id=$1`, [projectId, issueId])
}

export const count = async (pool: Pool, text: string, params: unknown[]) => Number((await pool.query<{ n: string }>(`select count(*)::text as n from ${text}`, params)).rows[0].n)


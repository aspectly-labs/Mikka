import 'server-only'
import type { PoolClient } from 'pg'
import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import type { workspaceDb } from '@/lib/workspace-db'
import * as workspaceSchema from '@/lib/db/workspace-schema'
import * as teamSchema from '@/lib/db/team-schema'
import { organizationMembers } from '@/lib/db/governance-schema'
import { lockAccountOrganizationOwnership } from '@/lib/governance/organization-ownership'
import { enqueueOrganizationAudit } from '@/lib/governance/audit'
import { enqueueOrganizationSeatSync, enqueueSeatSync } from '@/lib/governance/member-outbox'

const { workspaces, workspaceMembers, workspaceInvitations } = workspaceSchema
const { teams, teamMembers, teamIssues, teamProjects, teamIssueCreateReceipts, teamIssuePromotionReceipts } = teamSchema

export type WorkspaceTx = Pick<typeof workspaceDb, 'select' | 'delete' | 'execute' | 'update' | 'insert'>
export interface DeleteStatement { table: string; text: string; values: unknown[] }

export const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`

export async function localResourceAcl(client: Pick<PoolClient, 'query'>): Promise<boolean> {
  // A historical restore target may predate resource ACLs and deliberately
  // use search_path=<isolated schema>,public. Never fall through into the
  // live schema's authority or audit rows while replaying deletion there.
  return (await client.query<{ present: boolean }>(`select exists(select 1 from information_schema.tables
    where table_schema=current_schema() and table_name='resource_access_policies') as present`)).rows[0]?.present === true
}

export async function planWorkspaceMemberships(
  wtx: WorkspaceTx,
  userId: string,
): Promise<{ solo: string[]; shared: string[] } | { soleAdminOf: string[] }> {
  const memberships = await wtx.select({ workspaceId: workspaceMembers.workspaceId, role: workspaceMembers.role, status: workspaceMembers.status })
    .from(workspaceMembers).where(eq(workspaceMembers.userId, userId))
  const owned = await wtx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.userId, userId))
  const ids = [...new Set([...memberships.map(row => row.workspaceId), ...owned.map(row => row.id)])].sort()
  if (!ids.length) return { solo: [], shared: [] }
  // Same lock order as role changes (lib/workspace-access.ts requireWorkspace): the workspace row first.
  const locked = await wtx.select({ id: workspaces.id, name: workspaces.name, kind: workspaces.kind, ownerId: workspaces.userId })
    .from(workspaces).where(inArray(workspaces.id, ids)).orderBy(workspaces.id).for('update')
  const others = await wtx.select({ workspaceId: workspaceMembers.workspaceId, role: workspaceMembers.role, status: workspaceMembers.status })
    .from(workspaceMembers).where(and(inArray(workspaceMembers.workspaceId, ids), ne(workspaceMembers.userId, userId)))
  const solo: string[] = [], shared: string[] = [], soleAdminOf: string[] = []
  for (const workspace of locked) {
    const rest = others.filter(row => row.workspaceId === workspace.id)
    // Migrated Personal peers are retained as suspended history. They cannot
    // administer the owner's tenant, or turn it into a shared workspace.
    if (workspace.kind === 'personal' && workspace.ownerId === userId) {
      if (rest.some(row => row.status === 'active')) soleAdminOf.push(workspace.name)
      else solo.push(workspace.id)
      continue
    }
    if (!rest.length) { solo.push(workspace.id); continue }
    shared.push(workspace.id)
    const mine = memberships.find(row => row.workspaceId === workspace.id)
    const anotherAdmin = rest.some(row => row.role === 'admin' && row.status === 'active')
    if (mine?.role === 'admin' && mine.status === 'active' && !anotherAdmin) soleAdminOf.push(workspace.name)
  }
  if (soleAdminOf.length) return { soleAdminOf }
  return { solo, shared }
}

export async function deleteSoloTeamAndWorkspaceRows(wtx: WorkspaceTx, soloWorkspaceIds: readonly string[]) {
  if (!soloWorkspaceIds.length) return
  const soloTeams = wtx.select({ id: teams.id }).from(teams).where(inArray(teams.workspaceId, [...soloWorkspaceIds]))
  await wtx.delete(teamMembers).where(inArray(teamMembers.teamId, soloTeams))
  await wtx.delete(teamIssues).where(inArray(teamIssues.workspaceId, [...soloWorkspaceIds]))
  await wtx.delete(teamProjects).where(inArray(teamProjects.workspaceId, [...soloWorkspaceIds]))
  await wtx.delete(teamIssueCreateReceipts).where(inArray(teamIssueCreateReceipts.workspaceId, [...soloWorkspaceIds]))
  await wtx.delete(teamIssuePromotionReceipts).where(inArray(teamIssuePromotionReceipts.workspaceId, [...soloWorkspaceIds]))
  await wtx.delete(teams).where(inArray(teams.workspaceId, [...soloWorkspaceIds]))
  await wtx.delete(workspaceInvitations).where(inArray(workspaceInvitations.workspaceId, [...soloWorkspaceIds]))
  await wtx.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, [...soloWorkspaceIds]))
}

export async function deleteUserMembershipsAndOrganizations(
  wtx: WorkspaceTx,
  userId: string,
  emailHash: string,
  sharedWorkspaceIds: readonly string[],
  removedOrganizationIds?: string[],
) {
  await wtx.delete(teamMembers).where(eq(teamMembers.userId, userId))
  await wtx.delete(workspaceMembers).where(eq(workspaceMembers.userId, userId))
  await wtx.delete(workspaceInvitations).where(and(
    sql`encode(sha256(convert_to(lower(${workspaceInvitations.email}), 'UTF8')), 'hex') = ${emailHash}`,
    eq(workspaceInvitations.status, 'pending'),
  ))
  // Canonical Workspace membership is cleaned here, including split-store
  // retries after the APP user has gone. Historical Org audit rows stay.
  await lockAccountOrganizationOwnership(wtx, userId)
  for (const workspaceId of sharedWorkspaceIds) {
    await enqueueSeatSync(wtx, workspaceId, 'account-deleted')
  }
  const removed = await wtx.delete(organizationMembers)
    .where(eq(organizationMembers.userId, userId))
    .returning({ organizationId: organizationMembers.organizationId })
  for (const { organizationId } of removed) {
    removedOrganizationIds?.push(organizationId)
    await enqueueOrganizationAudit(wtx, {
      organizationId, actorId: userId, action: 'organization.member_removed', targetId: userId, metadata: { reason: 'account_deletion' },
    })
    await enqueueOrganizationSeatSync(wtx, organizationId, 'account-deleted')
  }
}

export async function revokeRetainedFactoryState(client: PoolClient, userId: string, factoryTaskIds: readonly string[]) {
  if (!factoryTaskIds.length) return
  await client.query(`insert into factory_events("taskId","eventId",request,result)
    select t.id,g."jobId",jsonb_build_object('kind','account_deletion'),
      jsonb_build_object('previousStatus',t.status,'status','revoked')
    from factory_tasks t join account_deletion_guards g on g."subjectId"=t."userId"
    where t.id=any($1::uuid[]) and t."userId"=$2 and t.status in ('pending','running','waiting')
    on conflict ("taskId","eventId") do nothing`, [factoryTaskIds, userId])
  await client.query(`update factory_tasks set status='revoked',revision=revision+1,reason='Account deleted',"updatedAt"=now()
    where id=any($1::uuid[]) and "userId"=$2 and status in ('pending','running','waiting')`, [factoryTaskIds, userId])
  await client.query(`update factory_attempts set status='revoked',reason='Account deleted',"finishedAt"=coalesce("finishedAt",now())
    where "taskId"=any($1::uuid[]) and status in ('pending','running','waiting')`, [factoryTaskIds])
  await client.query(`update factory_approvals set "revokedAt"=coalesce("revokedAt",now())
    where "taskId"=any($1::uuid[]) and "userId"=$2`, [factoryTaskIds, userId])
  await client.query(`update factory_questions set status='cancelled',revision=revision+1,reason='Account deleted',"updatedAt"=now()
    where "taskId"=any($1::uuid[]) and "userId"=$2 and status in ('open','waiting_user','answered','resuming','blocked')`, [factoryTaskIds, userId])
  // Reserved publication may already be in provider IO. Its durable request
  // survives; revoking the task/approval fences all later writes.
  await client.query(`update factory_publications set status='uncertain'
    where "taskId"=any($1::uuid[]) and status='reserved'`, [factoryTaskIds])
}

export async function queryOwnedTablesAndFkChildren(client: Pick<PoolClient, 'query'>, ownerColumns: readonly string[]) {
  const { rows: owned } = await client.query<{ table: string; column: string; type: string }>(
    `select c.table_name as "table", c.column_name as "column", c.data_type as type from information_schema.columns c
     join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
     where c.table_schema = current_schema() and t.table_type = 'BASE TABLE' and c.column_name = any($1::text[])
     order by 1, 2`, [ownerColumns])
  // References without ON DELETE CASCADE must be cleared before their account or workspace parent.
  const { rows: references } = await client.query<{ child: string; childColumn: string; parent: string; parentColumn: string }>(
    `select ch.relname as child, ca.attname as "childColumn", pa.relname as parent, pc.attname as "parentColumn"
     from pg_constraint k
     join pg_class ch on ch.oid = k.conrelid join pg_namespace n on n.oid = ch.relnamespace
     join pg_class pa on pa.oid = k.confrelid
     join pg_attribute ca on ca.attrelid = k.conrelid and ca.attnum = k.conkey[1]
     join pg_attribute pc on pc.attrelid = k.confrelid and pc.attnum = k.confkey[1]
     where k.contype = 'f' and k.confdeltype in ('a', 'r') and array_length(k.conkey, 1) = 1 and n.nspname = current_schema()`)
  return { owned, references }
}

// PostgreSQL releases nested savepoints with their parent. Bound the depth
// while retaining a rollback point for each individual delete.
const DELETE_BATCH_SIZE = 32

/**
 * Runs the deletes until none is left. A delete that still has rows pointing
 * at it (a foreign key without ON DELETE CASCADE) waits for the next pass,
 * after the rows that point at it are gone. A pass that clears nothing means
 * something outside this account holds on to it: the whole deletion stops.
 */
export async function runToFixpoint(client: Pick<PoolClient, 'query'>, statements: DeleteStatement[]): Promise<void> {
  let pending = statements
  while (pending.length) {
    const blocked: DeleteStatement[] = []
    for (let start = 0; start < pending.length; start += DELETE_BATCH_SIZE) {
      const batch = pending.slice(start, start + DELETE_BATCH_SIZE)
      for (const [index, statement] of batch.entries()) {
        const savepoint = index === 0 ? 'account_delete_batch' : 'account_delete_step'
        await client.query(`savepoint ${savepoint}`)
        try {
          await client.query(statement.text, statement.values)
        } catch (error) {
          await client.query(`rollback to savepoint ${savepoint}`)
          if ((error as { code?: string }).code !== '23503') {
            await client.query('release savepoint account_delete_batch')
            throw error
          }
          blocked.push(statement)
        }
      }
      await client.query('release savepoint account_delete_batch')
    }
    if (blocked.length === pending.length) throw new Error(`account deletion blocked by references into: ${[...new Set(blocked.map(item => item.table))].join(', ')}`)
    pending = blocked
  }
}

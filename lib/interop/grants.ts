import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { db, pool, withDatabaseClient } from '@/lib/db'
import { agentRuns, bots } from '@/lib/db/schema'
import { workspacePool } from '@/lib/workspace-db'
import { ActionFailureError } from '@/lib/action-error'
import { borrowTaskWorkspaceMembership, requireTaskWorkspace, withTaskWorkspace } from '@/lib/task-workspace'
import { tokenRevision, tokenWorkspace } from '@/lib/tokens/principal'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import { readThreadRootRunId } from '@/lib/threads/read'
import { botChatResourceId, lockResourceAccess } from '@/lib/resource-access/store'
import { SHARING_GRANT_ACTIONS, type ResourceAction, type ResourceKind } from '@/lib/resource-access/contract'
import { InteropError } from './errors'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { lockEnterpriseOrganizationRead } from '@/lib/enterprise/live-store'

/**
 * Explicit grants to a Bot, a run or a service identity (decision 2026-11-19-2200 §1).
 * Such a subject is authorized only by these rows. Creating one shares the
 * resource's content, so only someone holding `canManageAccess` (its owner)
 * may create it; a Workspace admin may list and revoke, never create, keeping
 * the rule that admin status never grants content.
 */
const GRANT_RESOURCE_KINDS = ['thread', 'artifact', 'bot', 'task', 'chat'] as const
const AGENT_GRANT_SUBJECTS = ['bot', 'run', 'service'] as const
type AgentGrantSubject = typeof AGENT_GRANT_SUBJECTS[number]

const agentGrantInput = z.object({
  subjectKind: z.enum(AGENT_GRANT_SUBJECTS),
  subjectId: z.uuid(),
  capabilities: z.array(z.enum(SHARING_GRANT_ACTIONS as [ResourceAction, ...ResourceAction[]])).min(1).max(SHARING_GRANT_ACTIONS.length),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
}).strict()

export interface AgentGrant { subjectKind: AgentGrantSubject; subjectId: string; capabilities: ResourceAction[]; expiresAt: string | null; createdAt: string }
type Manager = { userId: string; workspaceId: string; enterprise?: EnterprisePrincipal }
type Target = { kind: ResourceKind; id: string; workspaceId: string; ownerId: string | null }

function notFound(cause?: unknown): never {
  throw new InteropError('interop_not_found', cause === undefined ? {} : { cause })
}

function managerReader(manager: Manager) {
  return {
    id: manager.userId,
    [tokenWorkspace]: manager.workspaceId,
    ...(manager.enterprise ? { [enterprisePrincipal]: manager.enterprise } : {}),
  }
}

/**
 * The policy a caller names, in the caller's tenant. A thread is its root run;
 * a chat is named by its Bot and means that Bot owner's chat with it.
 */
async function target(manager: Manager, rawKind: string, rawId: string): Promise<Target> {
  const kind = z.enum(GRANT_RESOURCE_KINDS).safeParse(rawKind)
  if (!kind.success || !z.uuid().safeParse(rawId).success) notFound()
  try { await requireTaskWorkspace(managerReader(manager), manager.workspaceId) }
  catch (error) { if (error instanceof ActionFailureError) notFound(error); throw error }
  let id = rawId
  if (kind.data === 'thread') {
    const [run] = await db.select({ userId: agentRuns.userId, workspaceId: agentRuns.workspaceId }).from(agentRuns).where(eq(agentRuns.id, rawId))
    if (!run || run.workspaceId !== manager.workspaceId) notFound()
    const root = await readThreadRootRunId(pool, run.userId, rawId)
    if (!root) notFound()
    id = root
  }
  if (kind.data === 'chat') {
    const [bot] = await db.select({ ownerId: bots.ownerId, workspaceId: bots.workspaceId }).from(bots).where(eq(bots.id, rawId))
    if (!bot?.ownerId || bot.workspaceId !== manager.workspaceId) notFound()
    id = botChatResourceId(bot.ownerId, rawId)
  }
  const { rows: [policy] } = await pool.query<{ ownerId: string | null }>(
    'SELECT "ownerId" FROM resource_access_policies WHERE kind=$1 AND id=$2 AND "workspaceId"=$3', [kind.data, id, manager.workspaceId])
  if (!policy) notFound()
  return { kind: kind.data, id, workspaceId: manager.workspaceId, ownerId: policy.ownerId }
}

async function canManage(manager: Manager, resource: Target): Promise<boolean> {
  const { rows: [row] } = await pool.query<{ allowed: boolean }>(
    `SELECT mikka_resource_acl_allowed('account',$1,$2,$3,$4,'canManageAccess') AS allowed`, [manager.userId, resource.workspaceId, resource.kind, resource.id])
  return row?.allowed === true
}

async function isAdmin(manager: Manager, workspace: Pick<PoolClient, 'query'> = workspacePool): Promise<boolean> {
  const { rowCount } = await workspace.query(`SELECT 1 FROM mikka_workspace_members
    WHERE "workspaceId"=$1 AND "userId"=$2 AND status='active' AND role='admin'`, [manager.workspaceId, manager.userId])
  return Boolean(rowCount)
}

/** The subject exists, in the same tenant, and is alive. */
async function requireSubject(workspaceId: string, kind: AgentGrantSubject, id: string): Promise<void> {
  if (kind === 'bot') {
    const [found] = await db.select({ id: bots.id }).from(bots)
      .where(and(eq(bots.id, id), eq(bots.workspaceId, workspaceId), isNull(bots.archivedAt)))
      .limit(1)
    if (!found) throw new InteropError('interop_invalid_request')
    return
  }
  if (kind === 'run') {
    const [found] = await db.select({ id: agentRuns.id }).from(agentRuns)
      .where(and(eq(agentRuns.id, id), eq(agentRuns.workspaceId, workspaceId)))
      .limit(1)
    if (!found) throw new InteropError('interop_invalid_request')
    return
  }
  const found = await workspacePool.query('SELECT 1 FROM mikka_workspace_service_identities WHERE id=$1 AND "workspaceId"=$2 AND enabled', [id, workspaceId])
  if (!found.rowCount) throw new InteropError('interop_invalid_request')
}

async function grantsOf(resource: Target): Promise<AgentGrant[]> {
  const { rows } = await pool.query<{ subjectKind: AgentGrantSubject; subjectId: string; capabilities: ResourceAction[]; expiresAt: Date | null; createdAt: Date }>(
    `SELECT "subjectKind","subjectId",capabilities,"expiresAt","createdAt" FROM resource_access_grants
     WHERE "resourceKind"=$1 AND "resourceId"=$2 AND "subjectKind" IN ('bot','run','service') ORDER BY "createdAt","subjectKind","subjectId"`, [resource.kind, resource.id])
  return rows.map(row => ({ ...row, expiresAt: row.expiresAt?.toISOString() ?? null, createdAt: row.createdAt.toISOString() }))
}

/** Bot, run and service grants on one resource. Owner or Workspace admin. */
export async function listAgentGrants(manager: Manager, kind: string, id: string): Promise<{ resource: { kind: ResourceKind; id: string }; grants: AgentGrant[] }> {
  const resource = await target(manager, kind, id)
  if (!await canManage(manager, resource) && !await isAdmin(manager)) notFound()
  return { resource: { kind: resource.kind, id: resource.id }, grants: await grantsOf(resource) }
}

type GrantWriteSource = 'agent_access_grant' | 'agent_access_revoke'

/** Workspace membership and linkage stay pinned until the APP transaction commits. */
async function withGrantWrite<T>(manager: Manager, resource: Target, source: GrantWriteSource, write: () => Promise<T>): Promise<T> {
  const credential = manager.enterprise
  if (credential?.kind !== 'pat' || credential.workspaceId !== resource.workspaceId || !credential[tokenRevision]) notFound()
  try {
    return await withTaskWorkspace(managerReader(manager), resource.workspaceId, async (_workspace, workspace) => {
      const membership = borrowTaskWorkspaceMembership(manager.userId, resource.workspaceId)
      if (!membership) notFound()
      try {
        const { rows: [link] } = await workspace.execute<{ organizationId: string }>(sql`select "organizationId"
          from mikka_organization_workspaces where "workspaceId"=${resource.workspaceId}::uuid`)
        const adminRevoking = source === 'agent_access_revoke' && await isAdmin(manager, membership.workspaceClient)
        return await writeTransaction(pool, app => withDatabaseClient(app, async () => {
          if (adminRevoking) {
            // Administrative revocation only needs the tenant's root policy row.
            const { rows } = await db.execute(sql`select id from resource_access_policies
              where kind=${resource.kind} and id=${resource.id}::uuid and "workspaceId"=${resource.workspaceId}::uuid for update`)
            if (!rows.length) notFound()
          } else {
            const { kind, id, workspaceId } = resource
            await lockResourceAccess(db, manager.userId, { kind, id, workspaceId }, 'canManageAccess', true)
          }
          if (link) await lockEnterpriseOrganizationRead(app, link.organizationId)
          await membership.check(app)

          // Keep the credential row pinned through the APP commit. Compare its
          // revision and wall-clock expiry in a fresh statement after the wait.
          await db.execute(sql`select id from personal_access_tokens where id=${credential.tokenId}::uuid
            and "userId"=${manager.userId} and "workspaceId"=${resource.workspaceId}::uuid for share`)
          const { rows: [current] } = await db.execute<{ tokenHash: string }>(sql`select "tokenHash" from personal_access_tokens
            where id=${credential.tokenId}::uuid and "userId"=${manager.userId} and "workspaceId"=${resource.workspaceId}::uuid
            and "revokedAt" is null and ("expiresAt" is null or "expiresAt">clock_timestamp())`)
          if (current?.tokenHash !== credential[tokenRevision]) notFound()

          await db.execute(sql`select set_config('mikka.acl_actor',${manager.userId},true),set_config('mikka.acl_source',${source},true)`)
          return write()
        }), {
          async authorizeCommit(app) {
            // The row lease pins revocation and rotation. Expiry still advances during the write.
            const { rows } = await app.query(`select 1 from personal_access_tokens
              where id=$1::uuid and "userId"=$2 and "workspaceId"=$3::uuid
              and ("expiresAt" is null or "expiresAt">clock_timestamp())`,
            [credential.tokenId, manager.userId, resource.workspaceId])
            if (!rows.length) notFound()
          },
        })
      } finally {
        await membership.close()
      }
    })
  } catch (error) {
    if (error instanceof ActionFailureError) notFound(error)
    throw error
  }
}

/** Create or replace one subject's grant. Only the resource's manager (owner). */
export async function putAgentGrant(manager: Manager, kind: string, id: string, raw: unknown): Promise<AgentGrant> {
  const parsed = agentGrantInput.safeParse(raw)
  if (!parsed.success) throw new InteropError('interop_invalid_request', { cause: parsed.error })
  const input = parsed.data
  if (input.expiresAt && new Date(input.expiresAt).getTime() <= Date.now()) throw new InteropError('interop_invalid_request')
  const resource = await target(manager, kind, id)
  await requireSubject(resource.workspaceId, input.subjectKind, input.subjectId)
  await withGrantWrite(manager, resource, 'agent_access_grant', () =>
    db.execute(sql`insert into resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities,"expiresAt")
      values(${resource.kind},${resource.id}::uuid,${input.subjectKind},${input.subjectId},${sql.param([...new Set(input.capabilities)])}::text[],${input.expiresAt ?? null}::timestamptz)
      on conflict ("resourceKind","resourceId","subjectKind","subjectId") do update set capabilities=excluded.capabilities,"expiresAt"=excluded."expiresAt"`))
  const grant = (await grantsOf(resource)).find(row => row.subjectKind === input.subjectKind && row.subjectId === input.subjectId)
  if (!grant) notFound()
  return grant
}

/** Revoke one subject's grant. Owner or Workspace admin: removing access never shares anything. */
export async function deleteAgentGrant(manager: Manager, kind: string, id: string, subjectKind: string, subjectId: string): Promise<{ revoked: boolean }> {
  if (!z.enum(AGENT_GRANT_SUBJECTS).safeParse(subjectKind).success || !z.uuid().safeParse(subjectId).success) notFound()
  const resource = await target(manager, kind, id)
  const result = await withGrantWrite(manager, resource, 'agent_access_revoke', () =>
    db.execute(sql`delete from resource_access_grants where "resourceKind"=${resource.kind} and "resourceId"=${resource.id}::uuid
      and "subjectKind"=${subjectKind} and "subjectId"=${subjectId}`))
  return { revoked: Boolean(result.rowCount) }
}

import 'server-only'
import { createHash } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db, withDatabaseTransaction } from '@/lib/db'
import { ActionFailureError } from '@/lib/action-error'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { activeTaskWorkspaces, taskReaderScope, withTaskWorkspace } from '@/lib/task-workspace'
import { workspaceDb } from '@/lib/workspace-db'
import type { IssueReader } from '@/lib/issue-visibility'
import { RESOURCE_ACTIONS, RESOURCE_KINDS, deniedResourceCapabilities, resourceManagementMetadata,
  type ResourceAction, type ResourceCapabilities, type ResourceKind, type ResourcePolicy, type ResourceReference } from './contract'

export type ResourceExecutor = Pick<typeof db, 'execute'>
const referenceSchema = z.object({ kind: z.enum(RESOURCE_KINDS), id: z.uuid(), workspaceId: z.uuid() }).strict()
const columns = sql`kind,id,"workspaceId","ownerId",visibility,revision,"parentKind","parentId",provenance,"createdAt","updatedAt"`

/** Historical bot chats use their real owner+bot identity; null legacy bots
 * have no tenant and remain quarantined until a trusted migration resolves it. */
export function botChatResourceId(ownerId: string, botId: string | null): string {
  const hex = createHash('sha256').update(`${ownerId}:${botId ?? 'coordinator'}`).digest('hex').slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** The caller has already proved the exact Workspace. All content checks,
 * including list predicates, resolve this same ancestry and grant function. */
export async function resourceActionAllowed(executor: ResourceExecutor, readerId: string, reference: ResourceReference, action: ResourceAction): Promise<boolean> {
  const { rows: [row] } = await executor.execute<{ allowed: boolean }>(sql`select mikka_resource_acl_allowed('account',${readerId},${reference.workspaceId}::uuid,${reference.kind},${reference.id}::uuid,${action}) as allowed`)
  return row?.allowed === true
}

export async function requireResourceAccess(reader: IssueReader, reference: ResourceReference, action: ResourceAction = 'canReadContent', executor: ResourceExecutor = db): Promise<void> {
  const parsed = referenceSchema.safeParse(reference)
  if (!parsed.success || !(await activeTaskWorkspaces(reader, reference.workspaceId)).length
    || !await resourceActionAllowed(executor, taskReaderScope(reader).userId, reference, action)) throw new ActionFailureError('issueNotFound')
}

/** Hold every ancestor until the application transaction ends. A parent may
 * have changed while locks were waiting, so compare the complete chain again
 * before authorizing. A grant mutation locks its policy row, too. This uses
 * row locks, never a Workspace-wide serial bottleneck or a stale ACL cache. */
export async function lockResourceAccess(executor: ResourceExecutor, userId: string, reference: ResourceReference, action: ResourceAction, writePolicy = false): Promise<ResourcePolicy> {
  return (await lockResourcesAccess(executor, userId, [{ reference, action }], writePolicy))[0]
}

/** Graph edits can touch several Tasks. Acquire the union of their ancestors
 * in one deterministic order before any content row, including overlapping
 * private parents; locking each resource separately can deadlock. */
export async function lockResourcesAccess(executor: ResourceExecutor, userId: string,
  requests: readonly { reference: ResourceReference; action: ResourceAction }[], writePolicy = false, returnPolicies = true): Promise<ResourcePolicy[]> {
  if (!requests.length) return []
  for (const { reference } of requests) referenceSchema.parse(reference)
  const roots = sql.join(requests.map(({ reference }) => sql`(${reference.kind}::text,${reference.id}::uuid)`), sql`, `)
  const ancestry = sql`with recursive ancestry as (
    select kind,id,"parentKind","parentId",0 as depth,array[kind||':'||id::text] as path,false as cycle
      from resource_access_policies where (kind,id) in (${roots})
    union all select p.kind,p.id,p."parentKind",p."parentId",a.depth+1,a.path||(p.kind||':'||p.id::text),(p.kind||':'||p.id::text)=any(a.path)
      from ancestry a join resource_access_policies p on p.kind=a."parentKind" and p.id=a."parentId" where a.depth<32 and not a.cycle
  )`
  const strength = writePolicy ? sql`for update of p` : sql`for share of p`
  const locked = await executor.execute<{ kind: ResourceKind; id: string }>(sql`${ancestry} select p.kind,p.id from resource_access_policies p
    where (p.kind,p.id) in (select kind,id from ancestry) order by p.kind,p.id ${strength}`)
  // One post-wait statement rechecks both ancestry and every requested action.
  // Content writers need the authorization result, not complete policy rows.
  const values = requests.map(({ reference, action }, position) => ({ ...reference, action, position }))
  const keys = locked.rows.map(row => `${row.kind}:${row.id}`)
  const { rows } = await executor.execute<ResourcePolicy & { allowed: boolean }>(sql`${ancestry}
    select ${returnPolicies ? sql`p.*,` : sql``}
      mikka_resource_acl_allowed('account',${userId},r."workspaceId",r.kind,r.id,r.action)
      and not exists(select 1 from ancestry a where not ((a.kind||':'||a.id::text)=any(${sql.param(keys)}::text[]))) as allowed
    from jsonb_to_recordset(${JSON.stringify(values)}::jsonb) r(kind text,id uuid,"workspaceId" uuid,action text,position integer)
    join resource_access_policies p on p.kind=r.kind and p.id=r.id order by r.position`)
  if (rows.length !== requests.length || rows.some(row => !row.allowed)) throw new ActionFailureError('issueNotFound')
  return returnPolicies ? rows.map(({ allowed: _allowed, ...policy }) => policy) : []
}

/** Canonical write lease: Workspace and membership first, then APP ACL rows,
 * then the caller's resource rows. Nested actions share this APP transaction. */
export async function withResourceAccess<T>(reader: IssueReader, reference: ResourceReference, action: ResourceAction,
  work: (policy: ResourcePolicy, tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>): Promise<T> {
  referenceSchema.parse(reference)
  return withTaskWorkspace(reader, reference.workspaceId, () => db.transaction(tx => withDatabaseTransaction(tx, async () => {
    const policy = await lockResourceAccess(tx, taskReaderScope(reader).userId, reference, action)
    return work(policy, tx)
  })))
}

/** Private administrative metadata is a separate projection. Admin status is
 * never passed to the database's content predicate and cannot grant content. */
export async function readResourceCapabilities(reader: IssueReader, reference: ResourceReference): Promise<ResourceCapabilities> {
  const denied = deniedResourceCapabilities()
  if (!referenceSchema.safeParse(reference).success || !(await activeTaskWorkspaces(reader, reference.workspaceId)).length) return denied
  const userId = taskReaderScope(reader).userId
  const { rows } = await db.execute<{ action: ResourceAction; allowed: boolean }>(sql`select action,
    mikka_resource_acl_allowed('account',${userId},${reference.workspaceId}::uuid,${reference.kind},${reference.id}::uuid,action) as allowed
    from unnest(${sql.param([...RESOURCE_ACTIONS])}::text[]) action`)
  const result = Object.fromEntries(rows.map(row => [row.action, row.allowed === true])) as ResourceCapabilities
  const [admin] = await workspaceDb.select({ role: workspaceMembers.role }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, reference.workspaceId), eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, 'active'), eq(workspaceMembers.role, 'admin'))).limit(1)
  if (admin) {
    const { rows: [policy] } = await db.execute<{ present: boolean }>(sql`select true as present from resource_access_policies where kind=${reference.kind} and id=${reference.id}::uuid and "workspaceId"=${reference.workspaceId}::uuid`)
    if (policy) { result.canReadMetadata = true; result.canViewUsage = true }
  }
  return result
}

export async function readResourceManagementMetadata(reader: IssueReader, reference: ResourceReference) {
  if (!(await readResourceCapabilities(reader, reference)).canReadMetadata) return null
  const { rows: [policy] } = await db.execute<ResourcePolicy>(sql`select ${columns} from resource_access_policies where kind=${reference.kind} and id=${reference.id}::uuid and "workspaceId"=${reference.workspaceId}::uuid`)
  return policy ? resourceManagementMetadata(policy) : null
}

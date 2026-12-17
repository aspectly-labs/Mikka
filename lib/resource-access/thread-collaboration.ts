import 'server-only'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { db, pool, withDatabaseTransaction } from '@/lib/db'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import type { IssueReader } from '@/lib/issue-visibility'
import { ActionFailureError } from '@/lib/action-error'
import { taskReaderScope, withTaskWorkspace } from '@/lib/task-workspace'
import { readOwnedThread } from '@/lib/thread-lifecycle-owner'
import { lockResourceAccess, requireResourceAccess, type ResourceExecutor } from './store'

const source = 'owner_thread_collaboration'
export const threadCollaboratorSchema = z.object({
  subjectId: z.string().trim().min(1).max(256),
  canComment: z.boolean().default(false),
}).strict()
export const revokeThreadCollaboratorSchema = threadCollaboratorSchema.pick({ subjectId: true })

/** Reference the current account grant and its last immutable change. An old
 * membership, delegate or grant is not proof that the owner named this person. */
type ShareScope = { root: SQL; workspace: SQL; owner: SQL; actor: SQL }
type NamedThreadMember = { rootRunId: string; workspaceId: string; ownerId: string; actorId: string }

/** Resolve an immutable named grant, without treating general ACLs as opt-in. */
function namedThreadGrant(scope: ShareScope) {
  return sql`FROM resource_access_grants g
    JOIN LATERAL (
      SELECT e.action,e.source,e."actorId",e."ownerId" FROM resource_access_events e
      WHERE e."resourceKind"='thread' AND e."resourceId"=g."resourceId" AND e."workspaceId"=${scope.workspace}::uuid
        AND e.action IN ('grant_insert','grant_update','grant_delete')
        AND e.detail->>'subjectKind'='account' AND e.detail->>'subjectId'=g."subjectId"
      ORDER BY e.revision DESC LIMIT 1
    ) proof ON proof.action <> 'grant_delete' AND proof.source=${source}
      AND proof."actorId"=${scope.owner} AND proof."ownerId"=${scope.owner}
    WHERE g."resourceKind"='thread' AND g."resourceId"=${scope.root}::uuid
      AND g."subjectKind"='account' AND g."subjectId"=${scope.actor}
`
}

function allowedNamedAction(scope: ShareScope, action: 'canReadContent' | 'canComment') {
  return sql`${action}=ANY(g.capabilities) AND (g."expiresAt" IS NULL OR g."expiresAt">clock_timestamp())
    AND mikka_resource_acl_allowed('account',${scope.actor},${scope.workspace}::uuid,'thread',g."resourceId",${action})`
}

function shareScope(member: NamedThreadMember): ShareScope {
  return { root: sql`${member.rootRunId}`, workspace: sql`${member.workspaceId}`, owner: sql`${member.ownerId}`, actor: sql`${member.actorId}` }
}

export async function namedThreadPermissions(executor: ResourceExecutor, member: NamedThreadMember) {
  const scope = shareScope(member)
  const { rows: [access] } = await executor.execute<{ canRead: boolean; canComment: boolean }>(
    sql`SELECT ${allowedNamedAction(scope, 'canReadContent')} AS "canRead",
      ${allowedNamedAction(scope, 'canComment')} AS "canComment" ${namedThreadGrant(scope)}`)
  return access ?? { canRead: false, canComment: false }
}

export async function namedThreadAccess(executor: ResourceExecutor, member: NamedThreadMember, action: 'canReadContent' | 'canComment') {
  const scope = shareScope(member)
  const { rows: [check] } = await executor.execute<{ allowed: boolean }>(
    sql`SELECT ${allowedNamedAction(scope, action)} AS allowed ${namedThreadGrant(scope)}`)
  return check?.allowed === true
}

/** Owner-only access control list. No profile data or independent grants. */
export async function listThreadCollaborators(reader: IssueReader, workspaceId: string, threadId: string) {
  const { userId } = taskReaderScope(reader)
  const thread = await readOwnedThread(pool, { ownerId: userId, workspaceId, runId: threadId })
  if (!thread) throw new ActionFailureError('runNotFound')
  await requireResourceAccess(reader, { kind: 'thread', id: thread.rootRunId, workspaceId }, 'canManageAccess')
  const share = namedThreadGrant({ root: sql`${thread.rootRunId}`, workspace: sql`${workspaceId}`, owner: sql`${userId}`, actor: sql`member."subjectId"` })
  const { rows: collaborators } = await db.execute<{ subjectId: string; canComment: boolean }>(sql`
    SELECT "subjectId", 'canComment'=ANY(capabilities) AS "canComment" FROM resource_access_grants member
    WHERE member."resourceKind"='thread' AND member."resourceId"=${thread.rootRunId}::uuid AND member."subjectKind"='account'
      AND EXISTS(SELECT 1 ${share}) ORDER BY "subjectId"`)
  return { threadId: thread.threadId, workspaceId, ownerId: userId, collaborators }
}

/** Same Thread ACL writer protocol and audit hook; do not replace other grants
 * or stop the owner's execution when a named reader/commenter is removed. */
export async function changeThreadCollaborator(reader: IssueReader, workspaceId: string, threadId: string,
  subjectId: string, access: { canComment: boolean } | null) {
  const { userId } = taskReaderScope(reader)
  return withTaskWorkspace(reader, workspaceId, async (_workspace, membership) => {
    const thread = await readOwnedThread(pool, { ownerId: userId, workspaceId, runId: threadId })
    if (!thread) throw new ActionFailureError('runNotFound')
    if (subjectId === userId) throw new ActionFailureError('validationGeneric')
    if (access) {
      const [recipient] = await membership.select({ id: workspaceMembers.userId }).from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, subjectId), eq(workspaceMembers.status, 'active'))).limit(1)
      if (!recipient) throw new ActionFailureError('workspaceAccessDenied')
    }
    const reference = { kind: 'thread', id: thread.rootRunId, workspaceId } as const
    return db.transaction(tx => withDatabaseTransaction(tx, async () => {
      const resource = await lockResourceAccess(tx, userId, reference, 'canManageAccess', true)
      if (resource.ownerId !== userId || resource.visibility === 'quarantined') throw new ActionFailureError('runNotFound')
      const { rows: [live] } = await tx.execute(sql`SELECT 1 FROM agent_runs WHERE id=${reference.id}::uuid
        AND "userId"=${userId} AND "workspaceId"=${workspaceId}::uuid AND "deletedAt" IS NULL`)
      if (!live) throw new ActionFailureError('runNotFound')
      await tx.execute(sql`SELECT set_config('mikka.acl_actor',${userId},true),set_config('mikka.acl_source',${source},true)`)
      const share = sql`EXISTS(SELECT 1 ${namedThreadGrant(shareScope({ rootRunId: reference.id, workspaceId, ownerId: userId, actorId: subjectId }))})`
      if (access) {
        const capabilities = access.canComment ? ['canReadContent', 'canComment'] : ['canReadContent']
        const changed = await tx.execute(sql`INSERT INTO resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities)
          VALUES ('thread',${reference.id}::uuid,'account',${subjectId},${sql.param(capabilities)}::text[])
          ON CONFLICT ("resourceKind","resourceId","subjectKind","subjectId") DO UPDATE
          SET capabilities=excluded.capabilities WHERE ${share}`)
        return changed.rowCount ? { threadId: thread.threadId, subjectId, capabilities } : null
      }
      const revoked = await tx.execute(sql`DELETE FROM resource_access_grants g
        WHERE g."resourceKind"='thread' AND g."resourceId"=${reference.id}::uuid AND g."subjectKind"='account' AND g."subjectId"=${subjectId}
          AND ${share}`)
      return { threadId: thread.threadId, subjectId, revoked: Boolean(revoked.rowCount) }
    }))
  })
}

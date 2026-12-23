import 'server-only'
import { and, eq, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool, withDatabaseClient } from '@/lib/db'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { THREAD_TRANSCRIPT_ACTION, type ResourcePolicy, type ResourceReference } from '@/lib/resource-access/contract'
import { lockResourceAccess, resourceActionAllowed } from '@/lib/resource-access/store'
import { activeWorkspaceShareIssuer, withTaskWorkspace, type WorkspaceTransaction } from '@/lib/task-workspace'
import { readOwnedThread } from '@/lib/thread-lifecycle-owner'
import { tokenWorkspace } from '@/lib/tokens/principal'

/** Internal server caller from an authenticated human session, never an HTTP input. */
type Human = { id: string; [enterprisePrincipal]: Extract<EnterprisePrincipal, { kind: 'session' }>; [tokenWorkspace]?: string }
const canonicalTarget = z.object({ workspaceId: z.uuid(), threadId: z.uuid().transform(value => value.toLowerCase()) }).strict()
type Target = z.input<typeof canonicalTarget>
type ScopedThread = { client: PoolClient; membership: WorkspaceTransaction; reference: ResourceReference; policy: ResourcePolicy; ownerId: string; attempts: string[] }
const unavailable = () => new ActionFailureError('runNotFound')
const MAX_SHARED_ATTEMPTS = 32
const MAX_SHARED_MESSAGES = 100
const MAX_SHARED_TEXT_BYTES = 32_768

/** Pin real tenant membership and the current root policy through each action.
 * Scope is taken explicitly from the verified link, never the UI selection.
 * Canonical Work Thread identities are required; internal execution aliases are not accepted. */
async function withNamedThread<T>(reader: Human, target: Target, mode: 'read' | 'list' | 'mutate', work: (scope: ScopedThread) => Promise<T>): Promise<T> {
  const parsed = canonicalTarget.safeParse(target)
  const session = reader[enterprisePrincipal]
  if (!parsed.success || session?.kind !== 'session') throw unavailable()
  const { workspaceId, threadId } = parsed.data
  try {
    return await withTaskWorkspace(reader, workspaceId, async (workspace, membership) => {
      if (workspace.kind !== 'team') throw unavailable()
      return writeTransaction(pool, client => withDatabaseClient(client, async () => {
        const { rowCount } = await client.query(`select 1 from session where id=$1 and "userId"=$2 and "expiresAt">clock_timestamp()`, [session.sessionId, reader.id])
        if (!rowCount) throw unavailable()
        const { rows: [thread] } = await client.query<{ ownerId: string | null }>(`select owner_id as "ownerId" from threads
          where id=$1 and workspace_id=$2 and kind='work' and archived_at is null`, [threadId, workspaceId])
        const ownerId = thread?.ownerId
        if (!ownerId || mode !== 'read' && ownerId !== reader.id) throw unavailable()
        const chain = await readOwnedThread(client, { ownerId, workspaceId, runId: threadId })
        if (!chain || chain.threadId !== threadId) throw unavailable()
        const reference = { kind: 'thread' as const, id: chain.rootRunId, workspaceId }
        const policy = await lockResourceAccess(db, reader.id, reference, mode === 'read' ? THREAD_TRANSCRIPT_ACTION : 'canManageAccess', mode === 'mutate')
        if (policy.ownerId !== ownerId || reader.id !== ownerId && !await activeWorkspaceShareIssuer(ownerId, workspaceId)) throw unavailable()
        const { rows: [live] } = await client.query(`select 1 from agent_runs r join threads t on t.id=$1 and t.workspace_id=$2 and t.owner_id=$3
          where r.id=$4 and r."workspaceId"=$2 and r."userId"=$3 and r."deletedAt" is null and r.kind<>'group_review'
            and t.kind='work' and t.archived_at is null`, [threadId, workspaceId, ownerId, chain.rootRunId])
        if (!live) throw unavailable()
        return work({ client, membership, reference, policy, ownerId, attempts: chain.attempts.slice(-MAX_SHARED_ATTEMPTS).map(row => row.runId) })
      }))
    })
  } catch (error) {
    if (error instanceof ActionFailureError && (error.code === 'workspaceAccessDenied' || error.code === 'issueNotFound'))
      throw new ActionFailureError('runNotFound', undefined, undefined, { cause: error })
    throw error
  }
}

function namedThreadGrant(rootId: string) {
  return sql`"resourceKind"='thread' and "resourceId"=${rootId}::uuid and "subjectKind"='account' and ${THREAD_TRANSCRIPT_ACTION}=any(capabilities)`
}

/** Opening this list does not create a link, a grant or an unread receipt. */
export async function listNamedTranscriptReaders(reader: Human, target: Target) {
  return withNamedThread(reader, target, 'list', async ({ reference, policy }) => {
    const { rows } = await db.execute<{ subjectId: string }>(sql`select "subjectId" from resource_access_grants
      where ${namedThreadGrant(reference.id)} order by "subjectId"`)
    return { revision: policy.revision, memberIds: rows.map(row => row.subjectId) }
  })
}

const namedChange = z.object({ memberId: z.string().min(1).max(256), expectedRevision: z.number().int().positive(), action: z.enum(['grant', 'revoke']) }).strict()

/** One intended member. Uses existing policy lock, CAS, audit and membership.
 * This is not general access replacement and never controls an owner's Run. */
export async function changeNamedTranscriptReader(reader: Human, target: Target, raw: z.input<typeof namedChange>) {
  const input = namedChange.parse(raw)
  return withNamedThread(reader, target, 'mutate', async ({ reference, membership, policy }) => {
    if (policy.revision !== input.expectedRevision) throw new ActionFailureError('issueOutdated')
    if (reader.id === input.memberId) throw new ActionFailureError('validationGeneric')
    if (input.action === 'grant') {
      const [member] = await membership.select({ id: workspaceMembers.userId }).from(workspaceMembers).where(and(
        eq(workspaceMembers.workspaceId, reference.workspaceId), eq(workspaceMembers.userId, input.memberId), eq(workspaceMembers.status, 'active'),
      )).for('share')
      if (!member) throw new ActionFailureError('validationGeneric')
    }
    await db.execute(sql`select set_config('mikka.acl_actor',${reader.id},true),set_config('mikka.acl_source',${`thread_transcript_${input.action}`},true)`)
    if (input.action === 'grant') {
      await db.execute(sql`insert into resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities)
        values('thread',${reference.id}::uuid,'account',${input.memberId},array[${THREAD_TRANSCRIPT_ACTION}]::text[])
        on conflict ("resourceKind","resourceId","subjectKind","subjectId") do update set capabilities=array_append(resource_access_grants.capabilities,${THREAD_TRANSCRIPT_ACTION})
        where not (${THREAD_TRANSCRIPT_ACTION}=any(resource_access_grants.capabilities))`)
      // A named grant cannot make an independently private parent readable.
      if (!await resourceActionAllowed(db, input.memberId, reference, THREAD_TRANSCRIPT_ACTION)) throw new ActionFailureError('validationGeneric')
    } else {
      const memberGrant = sql`${namedThreadGrant(reference.id)} and "subjectId"=${input.memberId}`
      await db.execute(sql`delete from resource_access_grants where ${memberGrant} and cardinality(capabilities)=1`)
      await db.execute(sql`update resource_access_grants set capabilities=array_remove(capabilities,${THREAD_TRANSCRIPT_ACTION}) where ${memberGrant}`)
    }
    const { rows: [updated] } = await db.execute<{ revision: number }>(sql`select revision from resource_access_policies where kind='thread' and id=${reference.id}::uuid`)
    return { revision: updated.revision }
  })
}

/** A bounded plain-text view: no Task metadata, diff, files, tool/log chunks,
 * agent run ID, secrets, plan, model, side events, or command capability. */
export async function readNamedThreadTranscript(reader: Human, target: Target) {
  return withNamedThread(reader, target, 'read', async ({ client, reference, ownerId, attempts }) => {
    const { rows } = await client.query<{ author: 'owner' | 'assistant'; text: string; at: Date }>(`with contents as (
      select m.id,'owner' as author,m.text,m."createdAt" as at from run_messages m
      join agent_runs r on r.id=m."runId" and r."userId"=$2 and r."workspaceId"=$3 and r."deletedAt" is null
      where m."runId"=any($1::uuid[]) and m."userId"=$2 and m.origin='owner'
      union all
      select r.id,'assistant' as author,r."lastReply" as text,coalesce(r."lastReplyAt",r."createdAt") as at from agent_runs r
      where r.id=any($1::uuid[]) and r."userId"=$2 and r."workspaceId"=$3 and r."deletedAt" is null
    ) select author,text,at from contents where length(trim(text))>0 and octet_length(text)<=$4
      order by at desc,id desc limit $5`, [attempts, ownerId, reference.workspaceId, MAX_SHARED_TEXT_BYTES, MAX_SHARED_MESSAGES])
    const { secretMaskerFor } = await import('@/lib/secrets/runtime')
    const mask = await secretMaskerFor({ workspaceId: reference.workspaceId, ownerId })
    return { threadId: target.threadId.toLowerCase(), messages: rows.reverse().map(row => ({ author: row.author, text: mask(row.text), at: row.at.toISOString() })) }
  })
}

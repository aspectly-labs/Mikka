import 'server-only'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { getTableColumns, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { ActionFailureError } from './action-error'
import { UNFINISHED_RUN_STATUSES } from './agent-run-statuses'
import { pool } from './db'
import { agentRuns, issues, threads } from './db/schema'
import { ExecutionIdentityError } from './execution-identity'
import { isThreadRun } from './issue-threads'
import { issueVisibilityPredicate } from './issue-visibility-policy'
import { runListChanged } from './live/lists'
import { issueThreadsChanged, runChanged } from './live/panels'
import { writeTransaction } from './operations/write-transaction'
import { effectiveRequestWorkspace, type RequestWorkspaceUser as User } from './request-workspace'
import { lockResourcesAccess } from './resource-access/store'
import { withTaskWorkspace } from './task-workspace'
import { executionBinding, threadAnchor, threadParentVisible } from './tenant-data/thread-bindings'
import { readRunChain, readThreadRootRunId, readThreadRunIds, type RunChain, type ThreadQueryable } from './threads/read'
import { tokenWorkspace } from './tokens/principal'

export const THREAD_RESTORE_DAYS = 30
const THREAD_TAG_MAX = 20
const THREAD_TAG_LENGTH = 60

type Owner = { ownerId: string; workspaceId: string }
type Anchor = Owner & { id: string; threadId: string; issueId: string | null; exact: boolean }
const { threadId: thread_id, ...runFields } = getTableColumns(agentRuns)
const runRecord = { ...runFields, thread_id }
const metadata = { thread_id, tags: agentRuns.tags, folder: agentRuns.folder }
export type OwnedThread = RunChain

/** A charge needs an exact execution bound to a work thread. */
export async function readExecutionThreadId(q: ThreadQueryable, actor: Owner & { runId: string }): Promise<string | null> {
  const run = await executionBinding(q, actor, actor.runId)
  return typeof run?.thread_id === 'string' ? run.thread_id : null
}

async function locate(q: ThreadQueryable, owner: Owner, id: string, mode: 'run' | 'thread' | 'either'): Promise<Anchor | null> {
  if (!z.guid().safeParse(id).success) return null
  const reference = id.toLowerCase()
  const row = await threadAnchor(q, owner, reference)
  if (!row || (mode === 'thread' && row.threadId !== reference) || (mode === 'run' && row.id !== reference)) return null
  return { ...owner, ...row, exact: row.id === reference }
}

/** Trusted callers include dispatch and billing transactions with uncommitted bindings. */
export async function readOwnedThread(q: ThreadQueryable, actor: Owner & ({ runId: string } | { threadId: string })): Promise<OwnedThread | null> {
  const anchor = 'threadId' in actor ? await locate(q, actor, actor.threadId, 'thread') : await locate(q, actor, actor.runId, 'either')
  if (!anchor) return null
  const chain = await readRunChain(q, actor.ownerId, anchor.id)
  return chain?.threadId === anchor.threadId ? chain : null
}

async function requestAnchor(user: User, id: string) {
  const workspaceId = await effectiveRequestWorkspace(user)
  return workspaceId ? locate(pool, { ownerId: user.id, workspaceId }, id, user[tokenWorkspace] ? 'either' : 'run') : null
}

async function readTarget(user: User, id: string) {
  const anchor = await requestAnchor(user, id)
  if (!anchor) return null
  const root = await readThreadRootRunId(pool, user.id, anchor.id)
  return root ? { ...anchor, root } : null
}

const scope = (t: Anchor) => sql`"userId"=${t.ownerId} AND "workspaceId"=${t.workspaceId}
  AND thread_id=${t.threadId} AND "issueId" IS NOT DISTINCT FROM ${t.issueId}::uuid`

/** Exact turns carry the execution identity, while persisted Thread links select the root. */
export async function threadSource(user: User, id: string) {
  const t = await readTarget(user, id)
  if (!t) return null
  const [source] = await drizzle(pool).select(runRecord).from(agentRuns).where(sql`
    id=${t.exact ? t.id : t.root} AND ${scope(t)} AND "deletedAt" IS NULL
      AND ${threadParentVisible(user.id, t.workspaceId)}
      AND EXISTS (SELECT 1 FROM ${agentRuns} WHERE id=${t.root} AND "deletedAt" IS NULL)`)
  return source ? { source, root: t.root } : null
}

type Patch = { taskId?: string | null; tags?: string[]; folder?: string | null }
type Spawn = { dispatchKey: string | null }
type Edit = 'remove' | 'undo' | 'delete' | 'restore' | 'source' | 'revoke' | 'organize' | 'move' | Patch
type LockedRun = Pick<typeof agentRuns.$inferSelect, 'id' | 'status' | 'botId' | 'deletedAt' | 'kind' | 'threadRelation'> & { restorable: boolean }
type Locked = Anchor & { root: string; latest: string; source: LockedRun; runIds: string[]; first: LockedRun; members: LockedRun[] }
const cutoff = sql`statement_timestamp()-make_interval(days => ${THREAD_RESTORE_DAYS})`

/** Dispatch fences precede content locks. A standalone continuation instead
 * serializes on the Thread row. Take a fresh chain snapshot after both waits. */
async function lockTarget(client: PoolClient, anchor: Anchor, edit: Edit, spawn?: Spawn): Promise<Locked | null> {
  const tx = drizzle(client)
  const { ownerId, workspaceId, issueId, threadId } = anchor
  const taskId = typeof edit === 'object' ? edit.taskId : undefined
  const tasks = [...new Set([issueId, taskId?.toLowerCase()].filter((id): id is string => !!id))].sort()
  const lock = (key: string) => client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key])
  for (const id of tasks) await lock(JSON.stringify(['task-thread', ownerId, id]))
  if (spawn) {
    // Cloud claims take policy before run locks. Both queues share admission's key-before-issue order.
    if (issueId) await (await import('./factory/task-dispatch')).lockFactoryHostDispatch(client, ownerId, issueId)
    if (issueId) await lock(`computer-policy:${workspaceId}`)
    if (spawn.dispatchKey) await lock(JSON.stringify(['dispatch-key', ownerId, spawn.dispatchKey]))
  }
  for (const id of tasks) await lock(JSON.stringify(['dispatch-issue', ownerId, id]))
  // A creator can always withdraw a public link, even after losing Task access.
  if (tasks.length && edit !== 'revoke') {
    const action = taskId === undefined && !spawn ? 'canReadContent' : 'canSteer'
    try {
      await lockResourcesAccess(tx, ownerId, tasks.map(id => ({ reference: { kind: 'task', workspaceId, id }, action })), false, false)
      const { rows } = await tx.execute(sql`SELECT id FROM ${issues} WHERE id=ANY(${sql.param(tasks)}::uuid[])
        AND ${issueVisibilityPredicate(ownerId, [workspaceId])} ORDER BY id FOR SHARE`)
      if (rows.length !== tasks.length) throw new ActionFailureError('issueNotFound')
    } catch (error) {
      if (taskId === undefined && error instanceof ActionFailureError && error.code === 'issueNotFound') return null
      throw error
    }
  }
  const { rowCount } = await tx.execute(sql`SELECT id FROM ${threads} WHERE id=${threadId} AND owner_id=${ownerId}
    AND workspace_id=${workspaceId} AND issue_id IS NOT DISTINCT FROM ${issueId}::uuid FOR UPDATE`)
  if (!rowCount) return null
  const { rows: members } = await tx.execute<LockedRun>(sql`SELECT id,status,"botId","deletedAt","deletedAt" > ${cutoff} AS restorable,kind,"threadRelation"
    FROM ${agentRuns} WHERE ${scope(anchor)} ORDER BY id FOR UPDATE`)
  const chain = await readThreadRunIds(client, ownerId, anchor.id)
  if (chain?.threadId !== threadId || members.length !== chain.runIds.length) return null
  const byId = new Map(members.map(run => [run.id, run]))
  const first = byId.get(chain.rootRunId)
  const source = anchor.exact ? byId.get(anchor.id) : first
  if (!first || !source) return null
  if (edit === 'delete' && source.deletedAt) return null
  if ((edit === 'source' || edit === 'organize' || edit === 'move' || typeof edit === 'object') && (first.deletedAt || source.deletedAt)) return null
  // Row-wise restore can leave expired attempts. Keep the full chain for recovery.
  const runIds = spawn || edit === 'move' ? chain.runIds.filter(id => byId.get(id)?.deletedAt === null) : chain.runIds
  return { ...anchor, root: first.id, latest: runIds.at(-1)!, runIds, first, source, members }
}

async function editThread<T>(user: User, id: string, edit: Edit, apply: (client: PoolClient, t: Locked) => Promise<T>, spawn?: Spawn) {
  const anchor = await requestAnchor(user, id)
  if (!anchor) return null
  const withLease = spawn ? (await import('./project-resources/store')).withProjectResourceLease : withTaskWorkspace
  const transact = spawn ? (await import('./factory/transaction')).withFactoryTransaction : writeTransaction
  const result = await withLease(user, anchor.workspaceId, () => transact(pool, async client => {
    const t = await lockTarget(client, anchor, edit, spawn)
    return t && { t, value: await apply(client, t) }
  }))
  if (!result) return null
  const { t, value } = result
  if (value === null || value === 'working' || edit === 'source' || edit === 'revoke') return value
  if (edit === 'remove' || edit === 'undo' || edit === 'organize') {
    for (const runId of t.runIds) await runListChanged(pool, runId)
  } else {
    await runListChanged(pool, t.root)
    await runChanged(pool, t.root)
    if (typeof edit === 'object' && edit.taskId !== undefined && t.issueId && t.issueId !== edit.taskId?.toLowerCase())
      await issueThreadsChanged(pool, t.issueId)
  }
  return value
}

/** Related records use the locked source and create their own invalidations. */
export function withThreadSource<T>(user: User, id: string, apply: (client: PoolClient, t: Locked) => Promise<T>, spawn?: Spawn) {
  return editThread(user, id, 'source', apply, spawn)
}

export type ThreadDeletion = { threadId: string; deletedAt: Date | null; restorableUntil: Date | null }

function deletion(threadId: string, deletedAt: Date | null): ThreadDeletion {
  return { threadId, deletedAt, restorableUntil: deletedAt ? new Date(deletedAt.getTime() + THREAD_RESTORE_DAYS * 86_400_000) : null }
}

const members = (t: Locked) => sql`${scope(t)} AND id=ANY(${sql.param(t.runIds)}::uuid[])`

export function removeThread(user: User, id: string) {
  return editThread(user, id, 'remove', async (client, t) => {
    if (t.members.some(r => UNFINISHED_RUN_STATUSES.some(status => status === r.status))) return 'working' as const
    const rows = await drizzle(client).update(agentRuns).set({
      deletedAt: sql`coalesce("deletedAt",now())`, deletedBy: sql`coalesce("deletedBy",${user.id})`, updatedAt: sql`now()`,
    }).where(members(t)).returning({ id: agentRuns.id, deletedAt: agentRuns.deletedAt })
    return deletion(t.threadId, rows.find(row => row.id === t.root)!.deletedAt)
  })
}

export function undoRemoveThread(user: User, id: string) {
  return editThread(user, id, 'undo', async (client, t) => {
    if (!t.first.deletedAt) return deletion(t.threadId, null)
    if (!t.first.restorable) return null
    const { rowCount } = await drizzle(client).execute(sql`UPDATE ${agentRuns} SET "deletedAt"=NULL,"deletedBy"=NULL,"updatedAt"=now()
      WHERE ${members(t)}`)
    return rowCount ? deletion(t.threadId, null) : null
  })
}

/** REST releases reusable dispatch keys, retaining standalone admission evidence. */
export function deleteThread(user: User, id: string) {
  return editThread(user, id, 'delete', async (client, t) => {
    const keep = sql`id=${t.root} AND "dispatchKey" LIKE 'standalone:%'`
    const { rowCount } = await drizzle(client).execute(sql`UPDATE ${agentRuns} SET "deletedAt"=now(),"deletedBy"=${user.id},
      "dispatchKey"=CASE WHEN ${keep} THEN "dispatchKey" END,
      "dispatchFingerprint"=CASE WHEN ${keep} THEN "dispatchFingerprint" END
      WHERE ${members(t)} AND "deletedAt" IS NULL`)
    return Boolean(rowCount)
  })
}

export function restoreThread(user: User, id: string) {
  return editThread(user, id, 'restore', async (client, t) => {
    const { rowCount } = await drizzle(client).execute(sql`UPDATE ${agentRuns} SET "deletedAt"=NULL,"deletedBy"=NULL
      WHERE ${members(t)} AND "deletedAt" > ${cutoff}`)
    return Boolean(rowCount)
  })
}

/**
 * Tags as the owner typed them: trimmed, inner whitespace folded, duplicates (ignoring case) dropped, at most
 * THREAD_TAG_MAX of at most THREAD_TAG_LENGTH characters. Anything else is null: the action refuses it.
 */
export function normalizeThreadTags(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > THREAD_TAG_MAX * 2) return null
  const tags: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return null
    const tag = item.replace(/\s+/g, ' ').trim()
    if (!tag) continue
    if ([...tag].length > THREAD_TAG_LENGTH) return null
    if (!tags.some(existing => existing.toLocaleLowerCase() === tag.toLocaleLowerCase())) tags.push(tag)
  }
  return tags.length > THREAD_TAG_MAX ? null : tags
}

const THREAD_FOLDER_LENGTH = 60

/** Folder name as typed by the owner: trimmed, NFC-normalized, at most 60 chars; empty/null clears it; invalid returns undefined. */
export function normalizeThreadFolder(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const folder = value.normalize('NFC').replace(/\s+/g, ' ').trim()
  if (!folder) return null
  return [...folder].length <= THREAD_FOLDER_LENGTH ? folder : undefined
}

async function retarget(client: PoolClient, t: Locked, taskId: string | null) {
  if (t.first.threadRelation === 'subagent' || !isThreadRun({ kind: t.first.kind })) return false
  const tx = drizzle(client)
  const ids = sql`${sql.param(t.runIds)}::uuid[]`
  const { rowCount } = await tx.execute(sql`UPDATE ${agentRuns} SET "issueId"=${taskId}
    WHERE ${members(t)} AND NOT EXISTS (
      SELECT 1 FROM factory_attempts a LEFT JOIN factory_tasks f ON f.id=a."taskId"
      WHERE a."runId"=ANY(${ids}) AND (a.stage IN ('review','verify','monitor') OR (f."attemptId"=a.id
        AND (a.status IN ('pending','running','waiting') OR f.status IN ('pending','running','waiting'))))
    )`)
  if (!rowCount) return false
  await tx.execute(sql`UPDATE ${threads} SET issue_id=${taskId},updated_at=now()
    WHERE id=${t.threadId} AND workspace_id=${t.workspaceId} AND owner_id=${t.ownerId}`)
  // Continuations parented to a previous execution keep that ancestry.
  await tx.execute(sql`UPDATE resource_access_policies SET "parentKind"=${taskId ? 'task' : null},"parentId"=${taskId}
    WHERE kind='thread' AND id=ANY(${ids}) AND "workspaceId"=${t.workspaceId} AND "ownerId"=${t.ownerId}
      AND ("parentKind" IS NULL OR "parentKind"='task')`)
  return true
}

function updateRoot(client: PoolClient, t: Locked, { taskId = t.issueId, tags, folder }: Patch) {
  return drizzle(client).update(agentRuns).set({ tags, folder, updatedAt: sql`now()` })
    .where(sql`id=${t.root} AND ${scope({ ...t, issueId: taskId })}`)
}

export async function patchThread(user: User, id: string, patch: Patch) {
  if (patch.taskId === undefined && patch.tags === undefined && patch.folder === undefined)
    return (await threadSource(user, id))?.source ?? null
  try {
    return await editThread(user, id, patch, async (client, t) => {
      if (patch.taskId !== undefined && !await retarget(client, t, patch.taskId)) return null
      const [root] = await updateRoot(client, t, patch).returning(runRecord)
      return root
    })
  } catch (error) {
    if (error instanceof ActionFailureError && error.code === 'issueNotFound') return 'forbidden' as const
    throw error
  }
}

export async function threadMetadata(user: User, id: string, fields: Pick<Patch, 'tags' | 'folder'>) {
  if (fields.tags !== undefined || fields.folder !== undefined)
    return editThread(user, id, 'organize', async (client, t) => {
      const [root] = await updateRoot(client, t, fields).returning(metadata)
      return root
    })
  const t = await readTarget(user, id)
  if (!t) return null
  const [row] = await drizzle(pool).select(metadata).from(agentRuns).where(sql`id=${t.root} AND ${scope(t)}
    AND ${threadParentVisible(user.id, t.workspaceId)} AND "deletedAt" IS NULL`)
  return row ?? null
}

export async function listWorkspaceThreadFolders(user: User) {
  const workspaceId = await effectiveRequestWorkspace(user)
  if (!workspaceId) return []
  const { rows } = await drizzle(pool).execute<{ folder: string }>(sql`
    SELECT DISTINCT folder FROM ${agentRuns} WHERE "userId"=${user.id} AND "workspaceId"=${workspaceId}
      AND ${threadParentVisible(user.id, workspaceId)} AND "deletedAt" IS NULL AND folder IS NOT NULL AND btrim(folder) <> '' ORDER BY folder LIMIT 100`)
  return rows.map(row => row.folder)
}

export async function threadAutomationSeed(user: User, id: string) {
  const t = await readTarget(user, id)
  if (!t) return null
  const { rows: [root] } = await drizzle(pool).execute<{ title: string; asked: string }>(sql`
    SELECT coalesce(r.title,${issues.title},'') AS title,
      CASE WHEN r."promptTaskStart">=0 AND r."promptTaskLength" BETWEEN 0 AND length(r.prompt)-r."promptTaskStart"::bigint
        THEN substr(r.prompt,r."promptTaskStart"+1,r."promptTaskLength") ELSE r.prompt END AS asked
    FROM ${agentRuns} r LEFT JOIN ${issues} ON ${issues.id}=r."issueId" AND ${issueVisibilityPredicate(user.id, [t.workspaceId])}
    WHERE r.id=${t.root} AND r.thread_id=${t.threadId} AND r."userId"=${t.ownerId} AND r."workspaceId"=${t.workspaceId}
      AND r."deletedAt" IS NULL AND r."issueId" IS NOT DISTINCT FROM ${issues.id} AND ${issues.id} IS NOT DISTINCT FROM ${t.issueId}::uuid`)
  if (!root) return null
  return t.issueId ? { singleThreadId: t.root, title: root.title.slice(0, 200), prompt: root.asked.trim().slice(0, 10_000) } : 'noTask' as const
}

export async function moveThread(user: User, id: string, { deviceId }: { deviceId: string }, expectedIssue?: string | null) {
  if (deviceId !== 'cloud' && !z.guid().safeParse(deviceId).success) return null
  const { moveLockedThread } = await import('./thread-lifecycle-move')
  try {
    return await editThread(user, id, 'move', async (client, t) => {
      if (expectedIssue != null && expectedIssue.toLowerCase() !== t.issueId) return null
      return moveLockedThread(client, t, deviceId)
    })
  } catch (error) {
    if (error instanceof ExecutionIdentityError) return null
    throw error
  }
}

export const SHARE_PREFIX = 'mkt_'
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

export function createThreadShare(user: User, id: string) {
  return withThreadSource(user, id, async (client, t) => {
    const token = `${SHARE_PREFIX}${randomBytes(24).toString('base64url')}`
    const shareId = randomUUID()
    await client.query('INSERT INTO run_thread_shares(id,"runId","tokenHash","createdBy") VALUES($1,$2,$3,$4)',
      [shareId, t.root, hashToken(token), user.id])
    return { shareId, url: `/threads/shared/${token}` }
  })
}

export function revokeThreadShares(user: User, id: string) {
  return editThread(user, id, 'revoke', async (client, t) => {
    const { rowCount } = await client.query(`UPDATE run_thread_shares SET "revokedAt"=now()
      WHERE "runId"=$1 AND "createdBy"=$2 AND "revokedAt" IS NULL`, [t.root, user.id])
    return rowCount ?? 0
  })
}

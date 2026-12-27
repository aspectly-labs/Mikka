import { z } from 'zod'
import { executionBinding, threadAnchor, uniqueThreadBinding } from './tenant-data/thread-bindings'
import { readRunChain, type RunChain, type ThreadQueryable } from './threads/read'

export const THREAD_RESTORE_DAYS = 30
const THREAD_TAG_MAX = 20
const THREAD_TAG_LENGTH = 60

type Actor = { ownerId: string; workspaceId: string; runId: string }

export type OwnedThread = RunChain & { threadId: string }

/** A charge needs an exact execution bound to a work thread. */
export async function readExecutionThreadId(q: ThreadQueryable, actor: Actor): Promise<string | null> {
  const run = await executionBinding(q, actor, actor.runId)
  return typeof run?.thread_id === 'string' ? run.thread_id : null
}

/** Resolve a persisted Thread or an execution ID for owner-scoped operations.
 * Keep run-specific commands (e.g. forking from a particular turn) on exact run IDs. */
export async function readOwnedThread(q: ThreadQueryable, actor: Actor | { ownerId: string; workspaceId: string; threadId: string }): Promise<OwnedThread | null> {
  const id = 'threadId' in actor ? actor.threadId : actor.runId
  if (!z.guid().safeParse(id).success) return null
  const reference = id.toLowerCase()
  const anchor = await threadAnchor(q, actor, reference)
  if (typeof anchor !== 'string') return null
  const chain = await readRunChain(q, actor.ownerId, anchor)
  if (!chain) return null
  const ids = chain.attempts.map(attempt => attempt.runId)
  const row = await uniqueThreadBinding(q, actor, ids, reference)
  if (!row) return null
  if (('threadId' in actor || anchor !== reference) && row.id !== reference) return null
  return { ...chain, threadId: row.id as string }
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

/** The thread's tags; with `tags`, replaces them first. */
export async function threadTags(q: ThreadQueryable, actor: Actor, tags?: string[]): Promise<{ threadId: string; tags: string[] } | null> {
  const chain = await readOwnedThread(q, actor)
  if (!chain) return null
  const { rows: [row] } = tags
    ? await q.query('UPDATE agent_runs SET tags=$4::jsonb,"updatedAt"=now() WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3 AND "deletedAt" IS NULL RETURNING tags', [chain.rootRunId, actor.ownerId, actor.workspaceId, JSON.stringify(tags)])
    : await q.query('SELECT tags FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3 AND "deletedAt" IS NULL', [chain.rootRunId, actor.ownerId, actor.workspaceId])
  return row ? { threadId: chain.threadId, tags: (row.tags as string[] | null) ?? [] } : null
}

/** The thread's folder (#3333); with `folder !== undefined`, replaces or clears it on the chain's root run. */
export async function threadFolder(q: ThreadQueryable, actor: Actor, folder?: string | null): Promise<{ threadId: string; folder: string | null } | null> {
  const chain = await readOwnedThread(q, actor)
  if (!chain) return null
  const { rows: [row] } = folder !== undefined
    ? await q.query('UPDATE agent_runs SET folder=$4,"updatedAt"=now() WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3 AND "deletedAt" IS NULL RETURNING folder', [chain.rootRunId, actor.ownerId, actor.workspaceId, folder])
    : await q.query('SELECT folder FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3 AND "deletedAt" IS NULL', [chain.rootRunId, actor.ownerId, actor.workspaceId])
  return row ? { threadId: chain.threadId, folder: (row.folder as string | null) ?? null } : null
}

/** Distinct non-empty thread folders for the owner in this workspace. */
export async function listWorkspaceThreadFolders(q: ThreadQueryable, ownerId: string, workspaceId: string): Promise<string[]> {
  const { rows } = await q.query(
    `SELECT DISTINCT folder FROM agent_runs
     WHERE "userId"=$1 AND "workspaceId"=$2 AND "deletedAt" IS NULL AND folder IS NOT NULL AND btrim(folder) <> ''
     ORDER BY folder ASC LIMIT 100`,
    [ownerId, workspaceId],
  )
  return rows.map(row => String(row.folder))
}

/**
 * What 「做成自动化」 opens the automation editor with: each run goes to this thread (eachRun 'existing_thread', the
 * thread's root as singleThreadId), titled as the thread is and asking what the thread was first asked. The editor saves
 * it through createAutomation, which checks the thread again. A thread with no task cannot run again, so it has none.
 */
export async function threadAutomationSeed(q: ThreadQueryable, actor: Actor): Promise<{ singleThreadId: string; title: string; prompt: string } | 'noTask' | null> {
  const chain = await readOwnedThread(q, actor)
  if (!chain) return null
  const { rows: [root] } = await q.query(`SELECT r."issueId",coalesce(r.title,i.title,'') AS title,
      CASE WHEN r."promptTaskStart">=0 AND r."promptTaskLength" BETWEEN 0 AND length(r.prompt)-r."promptTaskStart"::bigint
        THEN substr(r.prompt,r."promptTaskStart"+1,r."promptTaskLength") ELSE r.prompt END AS asked
    FROM agent_runs r LEFT JOIN issues i ON i.id=r."issueId"
    WHERE r.id=$1 AND r."userId"=$2 AND r."workspaceId"=$3 AND r."deletedAt" IS NULL`, [chain.rootRunId, actor.ownerId, actor.workspaceId])
  if (!root) return null
  if (!root.issueId) return 'noTask'
  return { singleThreadId: chain.rootRunId, title: String(root.title).slice(0, 200), prompt: String(root.asked ?? '').trim().slice(0, 10_000) }
}

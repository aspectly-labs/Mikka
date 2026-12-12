import { z } from 'zod'
import { readRunChain, type RunChain, type RunChainQueryable } from './run-chain'
import { UNFINISHED_RUN_STATUSES } from './agent-run-statuses'

/**
 * A thread's lifecycle (#2936, Figma 1318:2 section 13): delete and restore, tags, and the seed of an automation made
 * from it. The execution history follows the root run and its continuations. Only its owner, in the Workspace
 * the thread belongs to, acts on it: any other reader (a teammate, the owner in another Workspace, an unknown run)
 * gets null, which the action reports as runNotFound.
 */

/** How long a deleted thread can be restored. After that it stays hidden and restore answers runNotFound. */
export const THREAD_RESTORE_DAYS = 30
export const THREAD_TAG_MAX = 20
export const THREAD_TAG_LENGTH = 60

type Actor = { ownerId: string; workspaceId: string; runId: string }

type OwnedThread = RunChain & { threadId: string }

/** Receipts belong to an exact execution. A Thread UUID alone cannot identify
 * a charge. Resolve historical chains only when that execution is unbound. */
export async function readExecutionThreadId(q: RunChainQueryable, actor: Actor): Promise<string | null> {
  const { rows: [run] } = await q.query(
    'SELECT thread_id FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3',
    [actor.runId, actor.ownerId, actor.workspaceId],
  )
  if (!run) return null
  if (typeof run.thread_id === 'string') return run.thread_id
  return (await readOwnedThread(q, actor))?.threadId ?? null
}

/** Resolve a persisted Thread or a historical execution link for owner-scoped operations.
 * Keep run-specific commands (e.g. forking from a particular turn) on exact run IDs. */
export async function readOwnedThread(q: RunChainQueryable, actor: Actor): Promise<OwnedThread | null> {
  if (!z.guid().safeParse(actor.runId).success) return null
  const reference = actor.runId.toLowerCase()
  const { rows } = await q.query(
    `SELECT id FROM agent_runs
     WHERE "userId"=$2 AND "workspaceId"=$3 AND (id=$1 OR thread_id=$1)
     ORDER BY (id=$1) DESC, id LIMIT 1`,
    [reference, actor.ownerId, actor.workspaceId],
  )
  const anchor = rows[0]?.id
  if (typeof anchor !== 'string') return null
  const chain = await readRunChain(q, actor.ownerId, anchor)
  if (!chain) return null
  // Partially migrated chains may have one binding plus nulls. Reject conflicting
  // bindings, split histories and ambiguous links before reading or writing.
  const ids = chain.attempts.map(attempt => attempt.runId)
  const { rows: [row] } = await q.query(
    `WITH binding AS (
       SELECT min(thread_id::text)::uuid AS id FROM agent_runs
       WHERE id=ANY($1::uuid[]) AND "userId"=$2 AND "workspaceId"=$3
       HAVING count(*)=cardinality($1::uuid[]) AND count(DISTINCT thread_id)<=1
     )
     SELECT binding.id FROM binding WHERE NOT EXISTS (
       SELECT 1 FROM agent_runs other WHERE (other.thread_id=binding.id OR other.thread_id=$4 OR other.id=$4)
       AND other."userId"=$2 AND other."workspaceId"=$3 AND other.id<>ALL($1::uuid[])
     )`, [ids, actor.ownerId, actor.workspaceId, reference],
  )
  if (!row || (anchor !== reference && row.id !== reference)) return null
  return { ...chain, threadId: typeof row.id === 'string' ? row.id : chain.rootRunId }
}

/** The owner's execution chain when every attempt is in this workspace. */
export async function ownedThreadChain(q: RunChainQueryable, { ownerId, workspaceId, runId }: Actor): Promise<RunChain | null> {
  const chain = await readRunChain(q, ownerId, runId)
  if (!chain) return null
  const ids = chain.attempts.map(attempt => attempt.runId)
  const { rows: [row] } = await q.query('SELECT count(*)::int AS n FROM agent_runs WHERE id=ANY($1::uuid[]) AND "userId"=$2 AND "workspaceId"=$3', [ids, ownerId, workspaceId])
  return Number(row?.n) === ids.length ? chain : null
}

export type ThreadDeletion = { threadId: string; deletedAt: Date | null; restorableUntil: Date | null }

function deletion(threadId: string, deletedAt: Date | null): ThreadDeletion {
  return { threadId, deletedAt, restorableUntil: deletedAt ? new Date(deletedAt.getTime() + THREAD_RESTORE_DAYS * 86_400_000) : null }
}

/**
 * Deletes a thread: every run of its chain is marked, so it leaves every list at once; nothing is removed. A thread
 * that is still working is not deleted (stop it first). Deleting it again keeps the first date.
 */
export async function deleteThread(q: RunChainQueryable, actor: Actor): Promise<ThreadDeletion | 'working' | null> {
  const chain = await readOwnedThread(q, actor)
  if (!chain) return null
  if (chain.attempts.some(attempt => (UNFINISHED_RUN_STATUSES as readonly string[]).includes(attempt.status))) return 'working'
  const { rows } = await q.query(`UPDATE agent_runs SET "deletedAt"=coalesce("deletedAt",now()),"deletedBy"=coalesce("deletedBy",$2),"updatedAt"=now()
    WHERE id=ANY($1::uuid[]) AND "userId"=$2 AND "workspaceId"=$3 RETURNING id::text,"deletedAt"`,
  [chain.attempts.map(attempt => attempt.runId), actor.ownerId, actor.workspaceId])
  const root = rows.find(row => row.id === chain.rootRunId)
  return root ? deletion(chain.threadId, root.deletedAt as Date) : null
}

/** Brings a deleted thread back within THREAD_RESTORE_DAYS. A thread that was never deleted is answered as it is. */
export async function restoreThread(q: RunChainQueryable, actor: Actor): Promise<ThreadDeletion | null> {
  const chain = await readOwnedThread(q, actor)
  if (!chain) return null
  const ids = chain.attempts.map(attempt => attempt.runId)
  const { rows: [root] } = await q.query('SELECT "deletedAt" FROM agent_runs WHERE id=$1 AND "userId"=$2', [chain.rootRunId, actor.ownerId])
  if (!root) return null
  if (!root.deletedAt) return deletion(chain.threadId, null)
  const { rowCount } = await q.query(`UPDATE agent_runs SET "deletedAt"=NULL,"deletedBy"=NULL,"updatedAt"=now()
    WHERE id=ANY($1::uuid[]) AND "userId"=$2 AND "workspaceId"=$3
      AND (SELECT "deletedAt" FROM agent_runs WHERE id=$4) > now()-make_interval(days => $5)`,
  [ids, actor.ownerId, actor.workspaceId, chain.rootRunId, THREAD_RESTORE_DAYS]) as unknown as { rowCount: number }
  return rowCount ? deletion(chain.threadId, null) : null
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

export const THREAD_FOLDER_LENGTH = 60

/** Folder name as typed by the owner: trimmed, NFC-normalized, at most 60 chars; empty/null clears it; invalid returns undefined. */
export function normalizeThreadFolder(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const folder = value.normalize('NFC').replace(/\s+/g, ' ').trim()
  if (!folder) return null
  return [...folder].length <= THREAD_FOLDER_LENGTH ? folder : undefined
}

/** The thread's tags; with `tags`, replaces them first. */
export async function threadTags(q: RunChainQueryable, actor: Actor, tags?: string[]): Promise<{ threadId: string; tags: string[] } | null> {
  const chain = await readOwnedThread(q, actor)
  if (!chain) return null
  const { rows: [row] } = tags
    ? await q.query('UPDATE agent_runs SET tags=$4::jsonb,"updatedAt"=now() WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3 AND "deletedAt" IS NULL RETURNING tags', [chain.rootRunId, actor.ownerId, actor.workspaceId, JSON.stringify(tags)])
    : await q.query('SELECT tags FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3 AND "deletedAt" IS NULL', [chain.rootRunId, actor.ownerId, actor.workspaceId])
  return row ? { threadId: chain.threadId, tags: (row.tags as string[] | null) ?? [] } : null
}

/** The thread's folder (#3333); with `folder !== undefined`, replaces or clears it on the chain's root run. */
export async function threadFolder(q: RunChainQueryable, actor: Actor, folder?: string | null): Promise<{ threadId: string; folder: string | null } | null> {
  const chain = await readOwnedThread(q, actor)
  if (!chain) return null
  const { rows: [row] } = folder !== undefined
    ? await q.query('UPDATE agent_runs SET folder=$4,"updatedAt"=now() WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3 AND "deletedAt" IS NULL RETURNING folder', [chain.rootRunId, actor.ownerId, actor.workspaceId, folder])
    : await q.query('SELECT folder FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3 AND "deletedAt" IS NULL', [chain.rootRunId, actor.ownerId, actor.workspaceId])
  return row ? { threadId: chain.threadId, folder: (row.folder as string | null) ?? null } : null
}

/** Distinct non-empty thread folders for the owner in this workspace. */
export async function listWorkspaceThreadFolders(q: RunChainQueryable, ownerId: string, workspaceId: string): Promise<string[]> {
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
export async function threadAutomationSeed(q: RunChainQueryable, actor: Actor): Promise<{ singleThreadId: string; title: string; prompt: string } | 'noTask' | null> {
  const chain = await ownedThreadChain(q, actor)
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

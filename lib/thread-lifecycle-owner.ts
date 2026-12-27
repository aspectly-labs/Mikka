import { z } from 'zod'
import { executionBinding, threadAnchor, uniqueThreadBinding } from './tenant-data/thread-bindings'
import { readRunChain, type RunChain, type ThreadQueryable } from './threads/read'

export const THREAD_RESTORE_DAYS = 30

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

const THREAD_FOLDER_LENGTH = 60

/** Folder name as typed by the owner: trimmed, NFC-normalized, at most 60 chars; empty/null clears it; invalid returns undefined. */
export function normalizeThreadFolder(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const folder = value.normalize('NFC').replace(/\s+/g, ' ').trim()
  if (!folder) return null
  return [...folder].length <= THREAD_FOLDER_LENGTH ? folder : undefined
}

import { and, eq, inArray } from 'drizzle-orm'
import { agentRuns, threads } from '@/lib/db/schema'
import { InteropError } from '@/lib/interop/errors'
import { ThreadInvariantError, type ThreadKind } from './invariants'
import {
  ensureBotHomeThread,
  type ThreadDb,
  type ThreadRecord,
} from './store'

export interface ThreadRunMetadata {
  runId: string
  threadId: string
  kind: ThreadKind
  botId: string | null
  environmentId: string | null
  title: string | null
}

const NOT_FOUND_CODES = new Set(['thread_not_found', 'thread_bot_not_found'])
const INVALID_REQUEST_CODES = new Set([
  'thread_issue_workspace_mismatch',
  'run_thread_workspace_mismatch',
])

/**
 * Translate domain invariant and store errors into fail-closed `InteropError`s
 * while preserving the underlying cause.
 */
function mapThreadStoreError(error: unknown): never {
  if (error instanceof ThreadInvariantError) {
    throw new InteropError('interop_invalid_request', { cause: error })
  }
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : ''
  if (NOT_FOUND_CODES.has(code)) {
    throw new InteropError('interop_not_found', { cause: error })
  }
  if (INVALID_REQUEST_CODES.has(code)) {
    throw new InteropError('interop_invalid_request', { cause: error })
  }
  throw error
}

/**
 * Production write path for `POST /api/v1/threads`: ensures the target Bot's
 * canonical `bot_home` first-class Thread exists before waking Eve.
 */
export async function ensureDirectThreadHome(
  db: ThreadDb,
  input: { workspaceId: string; ownerId: string; botId: string; title?: string | null },
  ensureHome = ensureBotHomeThread,
): Promise<ThreadRecord | null> {
  try {
    return await ensureHome(db, {
      workspaceId: input.workspaceId,
      ownerId: input.ownerId,
      botId: input.botId,
      title: input.title ?? null,
    })
  } catch (error) {
    mapThreadStoreError(error)
  }
}

/**
 * Production read path for `GET /api/v1/threads`: batch-reads first-class
 * `threads` metadata for a set of run IDs within one workspace via Drizzle.
 * Runs whose `thread_id` has not yet been backfilled simply omit metadata.
 */
export async function readThreadMetadataByRunIds(
  database: Pick<ThreadDb, 'select'>,
  workspaceId: string,
  runIds: readonly string[],
): Promise<Map<string, ThreadRunMetadata>> {
  const uniqueIds = [...new Set(runIds.filter(Boolean))]
  const result = new Map<string, ThreadRunMetadata>()
  if (uniqueIds.length === 0) return result

  const rows = await database
    .select({
      runId: agentRuns.id,
      threadId: threads.id,
      kind: threads.kind,
      botId: threads.botId,
      environmentId: threads.environmentId,
      title: threads.title,
    })
    .from(agentRuns)
    .innerJoin(threads, and(eq(threads.id, agentRuns.threadId), eq(threads.workspaceId, agentRuns.workspaceId)))
    .where(and(eq(agentRuns.workspaceId, workspaceId), inArray(agentRuns.id, uniqueIds)))

  for (const row of rows) {
    result.set(row.runId, {
      runId: row.runId,
      threadId: row.threadId,
      kind: row.kind,
      botId: row.botId,
      environmentId: row.environmentId,
      title: row.title,
    })
  }
  return result
}

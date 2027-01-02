import 'server-only'
import type { PoolClient } from 'pg'
import { withDatabaseClient } from '../db'
import type { ThreadKind } from '../db/schema'
import { maskFactoryNote } from '../factory/note-mask'
import type { Masker } from '../secrets/mask'
import { runSecretMasker, secretMaskerFor } from '../secrets/runtime'
import {
  readAuthorizedThreadScopeRow,
  readThreadTimelineSlice,
  type ThreadActor,
  type ThreadTimelineAnchor,
  type ThreadTimelineSource,
} from '../tenant-data/thread-context'
import type { ThreadQueryable } from './read'

export type { ThreadTimelineAnchor }

export type AuthorizedThreadScope = {
  threadId: string
  ownerId: string
  workspaceId: string
  botId: string
  environmentId: string | null
  issueId: string | null
  kind: ThreadKind
  title: string | null
  latestAttemptId: string | null
  latestOutcome: string | null
  latestRunId: string | null
  latestRunStatus: string | null
  repositoryKey: string | null
}

export type ThreadTimelineEntry = {
  id: string
  source: ThreadTimelineSource
  role: 'user' | 'assistant' | 'system'
  text: string
  createdAt: Date
  attemptId: string | null
  runId: string | null
  messageId: string | null
}

export type ThreadTranscriptSnapshot = {
  scope: AuthorizedThreadScope
  entries: ThreadTimelineEntry[]
  truncated: boolean
}

const DEFAULT_MAX_ENTRIES = 40
const CAP_MAX_ENTRIES = 100
const DEFAULT_MAX_CHARS = 32_000
const CAP_MAX_CHARS = 64_000

function clampPositive(value: number | undefined, fallback: number, cap: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(cap, Math.max(1, Math.trunc(value)))
}

function isPoolClient(client: ThreadQueryable): client is PoolClient {
  return 'release' in client && typeof client.release === 'function'
}

async function resolveSliceMasker(
  client: ThreadQueryable,
  scope: AuthorizedThreadScope,
  entries: readonly ThreadTimelineEntry[],
): Promise<Masker> {
  const runIds = [...new Set(entries.map(entry => entry.runId).filter((id): id is string => id !== null))]
  const load = async (): Promise<Masker> => {
    const maskers: Masker[] = [
      await secretMaskerFor({ workspaceId: scope.workspaceId, ownerId: scope.ownerId }),
    ]
    for (const runId of runIds) {
      maskers.push(await runSecretMasker(runId))
    }
    return value => maskers.reduce((current, mask) => mask(current), value)
  }
  return isPoolClient(client) ? withDatabaseClient(client, load) : load()
}

/** Read an authorized Thread's identity, bindings, latest Foreman turn, latest Worker run, and repository key. */
export async function readThreadScope(
  client: ThreadQueryable,
  actor: ThreadActor,
  threadId: string,
): Promise<AuthorizedThreadScope | null> {
  const row = await readAuthorizedThreadScopeRow(client, actor, threadId)
  if (!row) return null
  return {
    threadId: row.threadId,
    ownerId: row.ownerId,
    workspaceId: row.workspaceId,
    botId: row.botId,
    environmentId: row.environmentId,
    issueId: row.issueId,
    kind: row.kind,
    title: row.title,
    latestAttemptId: row.latestAttemptId,
    latestOutcome: row.latestOutcome,
    latestRunId: row.latestRunId,
    latestRunStatus: row.latestRunStatus,
    repositoryKey: row.latestRunRepositoryKey ?? row.latestTurnRepositoryKey ?? null,
  }
}

/**
 * Read a secret-masked chronological transcript slice of a Thread, optionally cut at an anchor.
 * Fails closed (`null`) if the Thread is unauthorized/archived/deleted or the anchor is absent/foreign.
 */
export async function readThreadTranscript(
  client: ThreadQueryable,
  actor: ThreadActor,
  threadId: string,
  options: { anchor?: ThreadTimelineAnchor; maxEntries?: number; maxChars?: number } = {},
): Promise<ThreadTranscriptSnapshot | null> {
  const scope = await readThreadScope(client, actor, threadId)
  if (!scope) return null
  const maxEntries = clampPositive(options.maxEntries, DEFAULT_MAX_ENTRIES, CAP_MAX_ENTRIES)
  const maxChars = clampPositive(options.maxChars, DEFAULT_MAX_CHARS, CAP_MAX_CHARS)
  const slice = await readThreadTimelineSlice(client, scope, { anchor: options.anchor, limit: maxEntries })
  if (!slice) return null
  const masker = await resolveSliceMasker(client, scope, slice.entries)
  const kept: ThreadTimelineEntry[] = slice.entries.map(entry => ({
    ...entry,
    text: maskFactoryNote(entry.text, masker),
  }))
  let truncated = slice.truncated
  let totalChars = kept.reduce((sum, entry) => sum + entry.text.length, 0)
  while (totalChars > maxChars && kept.length > 1) {
    const removed = kept.shift()!
    totalChars -= removed.text.length
    truncated = true
  }
  return { scope, entries: kept, truncated }
}

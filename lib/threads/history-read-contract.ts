import { z } from 'zod'

const normalizedUuidSchema = z.uuid().transform(value => value.toLowerCase())

/**
 * R4 compatibility metadata for the transitional Run Chain fallback (#4072 / A02).
 *
 * Per ADR 2026-12-06-1325 and Architecture Evolution Policy R4/R6, callers must
 * read Thread history directly by `threadId`. Recursive Run Chain traversal is
 * permitted ONLY as an explicit, observable fallback when `threadId` is absent.
 */
export const LEGACY_RUN_CHAIN_HISTORY_SHIM = Object.freeze({
  id: 'legacy-run-chain-history-read',
  policyRule: 'R4',
  canonicalReplacement: 'thread_id_direct_read',
  retireCondition: 'All historical run rows backfilled with non-null threadId and all callers pass threadId directly',
} as const)

export type LegacyRunChainHistoryShim = typeof LEGACY_RUN_CHAIN_HISTORY_SHIM

export const threadHistoryAttemptSchema = z.strictObject({
  runId: normalizedUuidSchema,
  threadId: normalizedUuidSchema.nullable(),
  ownerId: z.string().min(1).max(256),
  workspaceId: normalizedUuidSchema.nullable(),
  attempt: z.number().int().min(1),
  status: z.string().min(1).max(64),
  createdAt: z.iso.datetime(),
})
export type ThreadHistoryAttempt = z.infer<typeof threadHistoryAttemptSchema>

export const threadHistoryReadQuerySchema = z.strictObject({
  ownerId: z.string().min(1).max(256),
  workspaceId: normalizedUuidSchema.nullable().optional(),
  threadId: normalizedUuidSchema.nullable().optional(),
  /** Legacy lookup key used ONLY when `threadId` is absent and fallback is allowed. */
  runId: normalizedUuidSchema.nullable().optional(),
  /** Fail closed instead of invoking the R4 legacy Run Chain fallback when `threadId` is absent. */
  forbidLegacyFallback: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
})
export type ThreadHistoryReadQuery = z.input<typeof threadHistoryReadQuerySchema>

export type ThreadHistoryReadStrategy = 'thread_id' | 'legacy_run_chain_fallback'

export type ThreadHistoryReadResult = {
  threadId: string
  latestRunId: string
  attempts: readonly ThreadHistoryAttempt[]
  truncated: boolean
  readStrategy: ThreadHistoryReadStrategy
  usedLegacyFallback: boolean
  legacyShim: LegacyRunChainHistoryShim | null
}

export type ThreadHistoryReaders = {
  /** Primary canonical reader: queries attempts directly by `threadId` without recursive chain traversal. */
  readByThreadId: (input: {
    ownerId: string
    workspaceId: string | null
    threadId: string
    limit: number
  }) => Promise<readonly ThreadHistoryAttempt[] | null>
  /**
   * Transitional R4 fallback reader: resolves a legacy Run Chain by `runId` ONLY
   * when `threadId` is absent and `forbidLegacyFallback` is not set.
   */
  readLegacyRunChain?: (input: {
    ownerId: string
    workspaceId: string | null
    runId: string
    limit: number
  }) => Promise<{ rootRunId: string; attempts: readonly ThreadHistoryAttempt[] } | null>
  /** Optional observability hook fired whenever the R4 legacy Run Chain fallback executes. */
  onLegacyFallback?: (event: {
    shimId: LegacyRunChainHistoryShim['id']
    ownerId: string
    runId: string
    resolvedThreadId: string | null
  }) => void
}

const DEFAULT_HISTORY_LIMIT = 64

function normalizeAndScopeAttempts(
  rawAttempts: readonly ThreadHistoryAttempt[],
  scope: { ownerId: string; workspaceId: string | null; limit: number },
): { attempts: ThreadHistoryAttempt[]; truncated: boolean } | null {
  const deduped = new Map<string, ThreadHistoryAttempt>()
  for (const raw of rawAttempts) {
    const parsed = threadHistoryAttemptSchema.safeParse(raw)
    if (!parsed.success) return null
    const item = parsed.data
    // Fail closed on cross-owner or cross-workspace leakage.
    if (item.ownerId !== scope.ownerId) return null
    if (scope.workspaceId !== null && item.workspaceId !== scope.workspaceId) return null
    deduped.set(item.runId, item)
  }

  if (deduped.size === 0) return null

  const sorted = [...deduped.values()].sort((left, right) => {
    if (left.attempt !== right.attempt) return left.attempt - right.attempt
    const timeDiff = Date.parse(left.createdAt) - Date.parse(right.createdAt)
    if (timeDiff !== 0) return timeDiff
    return left.runId.localeCompare(right.runId, 'en')
  })

  const truncated = sorted.length > scope.limit
  const bounded = truncated ? sorted.slice(-scope.limit) : sorted
  return { attempts: bounded, truncated }
}

/**
 * Canonical Thread-ID-first history read contract (#4072 / A02):
 *
 * 1. When `threadId` is provided, reads directly via `readers.readByThreadId`
 *    and NEVER invokes the legacy Run Chain reader.
 * 2. When `threadId` is absent, falls back to `readers.readLegacyRunChain` ONLY
 *    if a valid `runId` is provided, `forbidLegacyFallback` is not true, and a
 *    fallback reader is supplied — explicitly tagging the result with R4 shim
 *    metadata and invoking `onLegacyFallback` for retirement tracking.
 * 3. Fails closed (`null`) on invalid input, cross-owner/cross-workspace rows,
 *    or missing identifiers.
 */
export async function readThreadHistory(
  rawQuery: ThreadHistoryReadQuery,
  readers: ThreadHistoryReaders,
): Promise<ThreadHistoryReadResult | null> {
  const parsed = threadHistoryReadQuerySchema.safeParse(rawQuery)
  if (!parsed.success) return null

  const { ownerId, threadId, runId, forbidLegacyFallback = false } = parsed.data
  const workspaceId = parsed.data.workspaceId ?? null
  const limit = parsed.data.limit ?? DEFAULT_HISTORY_LIMIT

  // Path 1: Canonical Thread-ID-first direct read (zero recursive Run Chain traversal).
  if (threadId) {
    const rows = await readers.readByThreadId({ ownerId, workspaceId, threadId, limit })
    if (!rows || rows.length === 0) return null
    // Every attempt returned by a direct threadId read must belong to that threadId.
    if (rows.some(row => row.threadId !== null && row.threadId.toLowerCase() !== threadId)) return null
    const scoped = normalizeAndScopeAttempts(rows, { ownerId, workspaceId, limit })
    if (!scoped) return null
    const latest = scoped.attempts[scoped.attempts.length - 1]!
    return {
      threadId,
      latestRunId: latest.runId,
      attempts: scoped.attempts,
      truncated: scoped.truncated,
      readStrategy: 'thread_id',
      usedLegacyFallback: false,
      legacyShim: null,
    }
  }

  // Path 2: Explicit R4-annotated legacy Run Chain fallback when threadId is absent.
  if (forbidLegacyFallback || !runId || !readers.readLegacyRunChain) return null

  const legacy = await readers.readLegacyRunChain({ ownerId, workspaceId, runId, limit })
  if (!legacy) {
    readers.onLegacyFallback?.({
      shimId: LEGACY_RUN_CHAIN_HISTORY_SHIM.id,
      ownerId,
      runId,
      resolvedThreadId: null,
    })
    return null
  }

  const parsedRoot = normalizedUuidSchema.safeParse(legacy.rootRunId)
  if (!parsedRoot.success) return null
  const resolvedThreadId = parsedRoot.data

  const scoped = normalizeAndScopeAttempts(legacy.attempts, { ownerId, workspaceId, limit })
  if (!scoped) return null

  readers.onLegacyFallback?.({
    shimId: LEGACY_RUN_CHAIN_HISTORY_SHIM.id,
    ownerId,
    runId,
    resolvedThreadId,
  })

  const latest = scoped.attempts[scoped.attempts.length - 1]!
  return {
    threadId: resolvedThreadId,
    latestRunId: latest.runId,
    attempts: scoped.attempts,
    truncated: scoped.truncated,
    readStrategy: 'legacy_run_chain_fallback',
    usedLegacyFallback: true,
    legacyShim: LEGACY_RUN_CHAIN_HISTORY_SHIM,
  }
}

/**
 * Thread-ID-first history read strategy (ADR 2026-12-06-1325, #4072 A02).
 *
 * When a caller supplies a canonical `threadId`, history reads resolve directly
 * by `threadId` and NEVER walk the legacy Run Chain. Only when `threadId` is
 * absent does the reader fall back to the legacy Run Chain, explicitly tagged
 * with R4 compatibility metadata for eventual retirement.
 */

export type ThreadHistoryReadSource = 'thread_id_direct' | 'legacy_run_chain_fallback'

export interface LegacyRunChainCompatMetadata {
  readonly policyRule: 'R4'
  readonly owner: 'mikka-threads-architecture'
  readonly trackingIssue: '#4072'
  readonly adr: '2026-12-06-1325'
  readonly retirementCondition: string
}

export const LEGACY_RUN_CHAIN_COMPAT_META: LegacyRunChainCompatMetadata = Object.freeze({
  policyRule: 'R4',
  owner: 'mikka-threads-architecture',
  trackingIssue: '#4072',
  adr: '2026-12-06-1325',
  retirementCondition:
    'Retire once every agent_runs row has a non-null threadId backfilled from Stage 2 threads table and all callers pass threadId directly.',
})

export interface ThreadHistoryTargetSpec {
  readonly threadId?: string | null
  readonly legacyRunIds?: readonly string[]
}

export type ThreadHistoryReadPlan =
  | {
      readonly ok: true
      readonly source: 'thread_id_direct'
      readonly threadId: string
      readonly fallbackUsed: false
    }
  | {
      readonly ok: true
      readonly source: 'legacy_run_chain_fallback'
      readonly threadId: null
      readonly runIds: readonly string[]
      readonly fallbackUsed: true
      readonly compat: LegacyRunChainCompatMetadata
    }
  | {
      readonly ok: false
      readonly code: 'thread_history_target_required'
    }

export interface ThreadHistoryScopeInput {
  readonly threadId?: string | null
  readonly resolveRunIdsByThreadId?: (threadId: string) => Promise<readonly string[]>
  readonly resolveLegacyRunChain: () => Promise<readonly string[]>
}

export type ResolvedThreadHistoryScope =
  | {
      readonly source: 'thread_id_direct'
      readonly threadId: string
      readonly runIds: readonly string[]
      readonly fallbackUsed: false
    }
  | {
      readonly source: 'legacy_run_chain_fallback'
      readonly threadId: null
      readonly runIds: readonly string[]
      readonly fallbackUsed: true
      readonly compat: LegacyRunChainCompatMetadata
    }

function normalizeId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function dedupeNonEmptyRunIds(runIds: readonly string[] | undefined): readonly string[] {
  if (!runIds || runIds.length === 0) return Object.freeze([])
  const seen = new Set<string>()
  const unique: string[] = []
  for (const raw of runIds) {
    const id = normalizeId(raw)
    if (id && !seen.has(id)) {
      seen.add(id)
      unique.push(id)
    }
  }
  return Object.freeze(unique)
}

export function planThreadHistoryRead(target: ThreadHistoryTargetSpec): ThreadHistoryReadPlan {
  const threadId = normalizeId(target?.threadId)
  if (threadId !== null) {
    return {
      ok: true,
      source: 'thread_id_direct',
      threadId,
      fallbackUsed: false,
    }
  }

  const runIds = dedupeNonEmptyRunIds(target?.legacyRunIds)
  if (runIds.length === 0) {
    return { ok: false, code: 'thread_history_target_required' }
  }

  return {
    ok: true,
    source: 'legacy_run_chain_fallback',
    threadId: null,
    runIds,
    fallbackUsed: true,
    compat: LEGACY_RUN_CHAIN_COMPAT_META,
  }
}

/**
 * Resolves the concrete run scope for history reads:
 * 1. If `threadId` is present and `resolveRunIdsByThreadId` is provided, reads
 *    directly by `threadId` and NEVER invokes `resolveLegacyRunChain`.
 * 2. Otherwise falls back to `resolveLegacyRunChain` with explicit R4 metadata.
 */
export async function resolveThreadHistoryRunScope(
  input: ThreadHistoryScopeInput,
): Promise<ResolvedThreadHistoryScope> {
  const threadId = normalizeId(input.threadId)
  if (threadId !== null && input.resolveRunIdsByThreadId) {
    const directRunIds = dedupeNonEmptyRunIds(await input.resolveRunIdsByThreadId(threadId))
    return {
      source: 'thread_id_direct',
      threadId,
      runIds: directRunIds,
      fallbackUsed: false,
    }
  }

  const fallbackRunIds = dedupeNonEmptyRunIds(await input.resolveLegacyRunChain())
  return {
    source: 'legacy_run_chain_fallback',
    threadId: null,
    runIds: fallbackRunIds,
    fallbackUsed: true,
    compat: LEGACY_RUN_CHAIN_COMPAT_META,
  }
}

export function canAppendHistoryWindow(input: {
  readonly chain: string
  readonly runIds: readonly string[]
  readonly afterChain: string | undefined
  readonly afterRunId: string | undefined
}): boolean {
  return Boolean(input.afterChain && input.afterRunId && input.afterChain === input.chain && input.runIds.includes(input.afterRunId))
}

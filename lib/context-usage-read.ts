import type { Pool } from 'pg'
import { CONTEXT_CHARS_SQL, contextUsageFromCounts, type ContextUsage } from './context-usage'

/**
 * What a thread's run holds (lib/context-usage.ts). One query counts every
 * character in SQL and returns no text: a cursor read must stay small, so the
 * brief cannot be sent again to be measured (tests/thread-detail-bytes.db.test.ts).
 * It covers the whole run chain and the whole stored brief whatever the cursor
 * returned, so a cursor read reports the same usage as a full one. The caller
 * has already decided the reader may see these runs.
 */
export async function readContextUsage(
  q: { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> },
  runIds: readonly string[], rootRunId: string, latestRunId: string,
): Promise<ContextUsage> {
  const { rows: [counted] } = await q.query(CONTEXT_CHARS_SQL, [runIds, rootRunId, latestRunId])
  return usageFromRow(counted)
}

/** Only summaries need a context limit. The latest attempt identifies its own credential. */
export async function readSummaryContext(
  pool: Pick<Pool, 'query'>, runIds: readonly string[], rootRunId: string, latestRunId: string,
  ownerId: string, workspaceId: string | null,
) {
  const { rows: [row] } = await pool.query<{ modelSource: string; keyId: string | null }>(CONTEXT_CHARS_SQL, [runIds, rootRunId, latestRunId])
  const usage = usageFromRow(row)
  const model = usage.composerModel?.served ?? usage.composerModel?.selected
  let windowTokens: number | null = null
  if (model && row.modelSource === 'credits') {
    const { modelCatalog } = await import('./model-catalog-server')
    windowTokens = (await modelCatalog()).find(entry => entry.id === model)?.contextWindow ?? null
  } else if (model && row.keyId && workspaceId && row.modelSource === 'api_key') {
    const { usableApiKeys } = await import('./model-api-keys')
    const [key] = await usableApiKeys(pool, ownerId, workspaceId, row.keyId)
    windowTokens = key?.modelInfo?.[model]?.contextWindow ?? null
  }
  return { ...usage, windowTokens }
}

function usageFromRow(counted: Record<string, unknown>): ContextUsage {
  const count = (value: unknown) => Number(value ?? 0) || 0
  const counts = (ascii: unknown, other: unknown) => ({ ascii: count(ascii), other: count(other) })
  return contextUsageFromCounts({
    prompt: counts(counted?.promptAscii, counted?.promptOther),
    // The task range is sliced in SQL by the recorded code points, and is empty
    // when the range does not hold (lib/thread-prompt.ts rejects it there).
    task: counts(counted?.taskAscii, counted?.taskOther),
    messages: counts(counted?.messageAscii, counted?.messageOther),
    conversation: counts(counted?.conversationAscii, counted?.conversationOther),
    ...(typeof counted?.selectedModel === 'string' || typeof counted?.servedModel === 'string' ? { composerModel: {
      selected: typeof counted?.selectedModel === 'string' ? counted.selectedModel : null,
      served: typeof counted?.servedModel === 'string' ? counted.servedModel : null,
    } } : {}),
    model: typeof counted?.model === 'string' ? counted.model : null,
  })
}

import { z } from 'zod'
import { userWorkStatusSchema, type UserWorkStatus } from '../user-work-status'

const normalizedUuidSchema = z.uuid().transform(value => value.toLowerCase())

/**
 * Filter keys retired or forbidden from user-facing Thread search/filter
 * contracts (ADR 2026-12-06-1325: `Project` is retired; `Run` is internal-only).
 */
export const FORBIDDEN_THREAD_FILTER_KEYS = Object.freeze([
  'projectId',
  'projectIds',
  'runId',
  'rootRunId',
  'latestRunId',
  'runStatus',
  'runStatuses',
] as const)

const FORBIDDEN_FILTER_KEY_SET = new Set<string>(FORBIDDEN_THREAD_FILTER_KEYS)

export const threadSearchCursorSchema = z.strictObject({
  updatedAt: z.iso.datetime(),
  threadId: normalizedUuidSchema,
})
export type ThreadSearchCursor = z.infer<typeof threadSearchCursorSchema>

export const threadSearchFilterSchema = z.strictObject({
  workspaceId: normalizedUuidSchema,
  query: z.string().trim().max(200).optional(),
  environmentId: normalizedUuidSchema.nullable().optional(),
  botId: normalizedUuidSchema.nullable().optional(),
  statuses: z.array(userWorkStatusSchema).max(6).optional(),
  includeArchived: z.boolean().optional(),
  taskId: normalizedUuidSchema.nullable().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: threadSearchCursorSchema.optional(),
})
export type ThreadSearchFilterInput = z.input<typeof threadSearchFilterSchema>

export type NormalizedThreadSearchFilter = {
  workspaceId: string
  query: string | null
  environmentId: string | null | undefined
  botId: string | null | undefined
  statuses: readonly UserWorkStatus[] | null
  includeArchived: boolean
  taskId: string | null | undefined
  limit: number
  cursor: ThreadSearchCursor | null
}

export type ThreadSearchFilterParseResult =
  | { ok: true; filter: NormalizedThreadSearchFilter }
  | { ok: false; forbiddenKeys: readonly string[]; issues: readonly string[] }

const DEFAULT_SEARCH_LIMIT = 50

/**
 * Parse and normalize a Thread-first search/filter request fail-closed.
 * Explicitly flags retired `projectId*` and internal `runId*`/`runStatus*` keys.
 */
export function parseThreadSearchFilter(raw: unknown): ThreadSearchFilterParseResult {
  const forbiddenKeys: string[] = []
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of Object.keys(raw)) {
      if (FORBIDDEN_FILTER_KEY_SET.has(key)) forbiddenKeys.push(key)
    }
  }
  if (forbiddenKeys.length > 0) {
    return {
      ok: false,
      forbiddenKeys: forbiddenKeys.sort((a, b) => a.localeCompare(b, 'en')),
      issues: forbiddenKeys.map(key => `Forbidden filter key: ${key}`),
    }
  }

  const parsed = threadSearchFilterSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      ok: false,
      forbiddenKeys: [],
      issues: parsed.error.issues.map(issue => issue.message),
    }
  }

  const data = parsed.data
  const uniqueStatuses = data.statuses && data.statuses.length > 0 ? [...new Set(data.statuses)] : null
  const query = data.query && data.query.length > 0 ? data.query.toLowerCase() : null

  return {
    ok: true,
    filter: {
      workspaceId: data.workspaceId,
      query,
      environmentId: data.environmentId,
      botId: data.botId,
      statuses: uniqueStatuses,
      includeArchived: data.includeArchived ?? false,
      taskId: data.taskId,
      limit: data.limit ?? DEFAULT_SEARCH_LIMIT,
      cursor: data.cursor ?? null,
    },
  }
}

export type SearchableThreadItem = {
  threadId: string
  workspaceId: string
  environmentId: string | null
  botId: string | null
  taskId: string | null
  title: string | null
  status: UserWorkStatus
  updatedAt: string
}

export type ThreadSearchPage = {
  items: readonly SearchableThreadItem[]
  nextCursor: ThreadSearchCursor | null
}

/**
 * Pure reference evaluator for `NormalizedThreadSearchFilter`:
 * - Enforces strict `workspaceId` tenant isolation.
 * - Excludes `archived` threads unless `includeArchived: true` or `'archived'`
 *   is explicitly requested in `statuses`.
 * - Orders deterministically by `(updatedAt DESC, threadId DESC)` with keyset
 *   cursor pagination keyed on `(updatedAt, threadId)`.
 */
export function filterAndOrderThreads(
  filter: NormalizedThreadSearchFilter,
  items: readonly SearchableThreadItem[],
): ThreadSearchPage {
  const statusSet = filter.statuses ? new Set(filter.statuses) : null
  const allowArchived = filter.includeArchived || (statusSet?.has('archived') ?? false)
  const cursorTs = filter.cursor ? Date.parse(filter.cursor.updatedAt) : null

  const matched = items.filter(item => {
    if (item.workspaceId.toLowerCase() !== filter.workspaceId) return false
    if (!allowArchived && item.status === 'archived') return false
    if (statusSet && !statusSet.has(item.status)) return false
    if (filter.environmentId !== undefined && (item.environmentId?.toLowerCase() ?? null) !== filter.environmentId) return false
    if (filter.botId !== undefined && (item.botId?.toLowerCase() ?? null) !== filter.botId) return false
    if (filter.taskId !== undefined && (item.taskId?.toLowerCase() ?? null) !== filter.taskId) return false
    if (filter.query !== null) {
      const title = (item.title ?? '').toLowerCase()
      if (!title.includes(filter.query)) return false
    }
    if (cursorTs !== null && filter.cursor) {
      const itemTs = Date.parse(item.updatedAt)
      if (itemTs > cursorTs) return false
      if (itemTs === cursorTs && item.threadId.toLowerCase().localeCompare(filter.cursor.threadId, 'en') >= 0) return false
    }
    return true
  })

  const sorted = [...matched].sort((left, right) => {
    const timeDiff = Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
    if (timeDiff !== 0) return timeDiff
    return right.threadId.toLowerCase().localeCompare(left.threadId.toLowerCase(), 'en')
  })

  const page = sorted.slice(0, filter.limit)
  const hasMore = sorted.length > filter.limit
  const last = page[page.length - 1]
  const nextCursor: ThreadSearchCursor | null = hasMore && last
    ? { updatedAt: last.updatedAt, threadId: last.threadId.toLowerCase() }
    : null

  return { items: page, nextCursor }
}

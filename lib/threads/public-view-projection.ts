import { z } from 'zod'
import { deriveUserWorkStatus, userWorkStatusSchema, type UserWorkStatus, type UserWorkStatusInput } from '../user-work-status'

const normalizedUuidSchema = z.uuid().transform(value => value.toLowerCase())

/**
 * Internal execution identifiers that MUST NEVER leak into user-facing Thread
 * DTOs (ADR 2026-12-06-1325: `Run` is strictly internal-only; external Thread
 * identity converges onto `threadId`).
 */
export const FORBIDDEN_PUBLIC_RUN_KEYS = Object.freeze([
  'runId',
  'rootRunId',
  'latestRunId',
  'parentRunId',
  'continuesRunId',
  'retryOf',
  'runIds',
  'activeRunId',
  'run',
  'runs',
  'projectId',
] as const)

const FORBIDDEN_KEY_SET = new Set<string>(FORBIDDEN_PUBLIC_RUN_KEYS)

export const PUBLIC_THREAD_KINDS = ['work', 'bot_home', 'side'] as const
export type PublicThreadKind = (typeof PUBLIC_THREAD_KINDS)[number]

/**
 * Strict user-facing Thread DTO: uses `threadId` as the sole identifier,
 * canonical 6-state `UserWorkStatus`, and forbids internal `Run`/`Project` keys.
 */
export const publicThreadViewSchema = z.strictObject({
  threadId: normalizedUuidSchema,
  workspaceId: normalizedUuidSchema,
  botId: normalizedUuidSchema.nullable(),
  environmentId: normalizedUuidSchema.nullable(),
  taskId: normalizedUuidSchema.nullable(),
  title: z.string().max(300).nullable(),
  kind: z.enum(PUBLIC_THREAD_KINDS),
  status: userWorkStatusSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type PublicThreadView = z.infer<typeof publicThreadViewSchema>

export type InternalThreadRecord = {
  threadId?: string | null
  rootRunId?: string | null
  runId?: string | null
  latestRunId?: string | null
  continuesRunId?: string | null
  workspaceId: string
  botId?: string | null
  environmentId?: string | null
  taskId?: string | null
  issueId?: string | null
  projectId?: string | null
  title?: string | null
  kind?: PublicThreadKind
  status?: UserWorkStatus
  statusInput?: UserWorkStatusInput
  createdAt: string | Date
  updatedAt: string | Date
}

function toIsoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value
}

/**
 * Recursively scan any user-facing payload and return dotted paths of any
 * forbidden internal `Run` / `Project` keys found.
 */
export function findInternalRunLeaks(payload: unknown, prefix = '', seen = new WeakSet<object>()): string[] {
  if (payload === null || payload === undefined || typeof payload !== 'object') return []
  if (seen.has(payload)) return []
  seen.add(payload)

  const leaks: string[] = []
  if (Array.isArray(payload)) {
    for (let i = 0; i < payload.length; i++) {
      leaks.push(...findInternalRunLeaks(payload[i], `${prefix}[${i}]`, seen))
    }
    return leaks
  }

  for (const [key, value] of Object.entries(payload)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (FORBIDDEN_KEY_SET.has(key)) leaks.push(path)
    leaks.push(...findInternalRunLeaks(value, path, seen))
  }
  return leaks
}

/**
 * Fail-closed guard: throws if any user-facing Thread DTO leaks internal `Run`
 * or retired `Project` identifiers anywhere in its object graph.
 */
export function assertNoInternalRunLeak(payload: unknown): void {
  const leaks = findInternalRunLeaks(payload)
  if (leaks.length > 0) {
    throw new Error(`Public Thread DTO leaked forbidden internal key(s): ${leaks.join(', ')}`)
  }
}

/**
 * Project an internal Thread/Run record into a strict user-facing `PublicThreadView`.
 *
 * - Resolves external identity strictly to `threadId` (preferring `threadId`,
 *   falling back to `rootRunId` during migration, never emitting `runId` or `rootRunId`).
 * - Projects status into the canonical 6-state `UserWorkStatus`.
 * - Drops retired `projectId` and all internal execution keys.
 */
export function projectPublicThreadView(record: InternalThreadRecord): PublicThreadView {
  const rawThreadId = record.threadId ?? record.rootRunId ?? null
  const threadId = normalizedUuidSchema.parse(rawThreadId)
  const status: UserWorkStatus = record.status ?? deriveUserWorkStatus(record.statusInput ?? {})

  const projected = publicThreadViewSchema.parse({
    threadId,
    workspaceId: record.workspaceId,
    botId: record.botId ?? null,
    environmentId: record.environmentId ?? null,
    taskId: record.taskId ?? record.issueId ?? null,
    title: record.title ?? null,
    kind: record.kind ?? 'work',
    status,
    createdAt: toIsoString(record.createdAt),
    updatedAt: toIsoString(record.updatedAt),
  })

  assertNoInternalRunLeak(projected)
  return projected
}

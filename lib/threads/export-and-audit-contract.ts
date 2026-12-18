import { createHash } from 'node:crypto'
import { z } from 'zod'
import { userWorkStatusSchema, type UserWorkStatus } from '../user-work-status'

const normalizedUuidSchema = z.uuid().transform(value => value.toLowerCase())

/**
 * Keys strictly forbidden anywhere inside a portable Thread export/audit bundle
 * (#4072 / ADR 2026-12-06-1325 + credential hygiene):
 * - Internal execution / retired domain identifiers (`runId*`, `projectId`)
 * - Personal credentials, tokens, and secret material
 */
export const FORBIDDEN_EXPORT_KEYS = Object.freeze([
  'runId',
  'rootRunId',
  'latestRunId',
  'parentRunId',
  'continuesRunId',
  'retryOf',
  'projectId',
  'apiKey',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'password',
  'authorization',
  'cookie',
  'privateKey',
  'mcpCredential',
  'oauthToken',
] as const)

const FORBIDDEN_EXPORT_KEY_SET = new Set<string>(FORBIDDEN_EXPORT_KEYS)

export const exportedThreadMessageSchema = z.strictObject({
  messageId: normalizedUuidSchema,
  role: z.enum(['user', 'assistant', 'system']),
  text: z.string().max(100_000),
  createdAt: z.iso.datetime(),
})
export type ExportedThreadMessage = z.infer<typeof exportedThreadMessageSchema>

export const exportedThreadArtifactSchema = z.strictObject({
  artifactId: normalizedUuidSchema,
  group: z.enum(['plans', 'pullRequests', 'reports', 'captures']),
  title: z.string().max(300).nullable(),
  url: z.string().max(2_000).nullable(),
  createdAt: z.iso.datetime(),
})
export type ExportedThreadArtifact = z.infer<typeof exportedThreadArtifactSchema>

export const threadExportPayloadSchema = z.strictObject({
  version: z.literal(1),
  threadId: normalizedUuidSchema,
  workspaceId: normalizedUuidSchema,
  environmentId: normalizedUuidSchema.nullable(),
  botId: normalizedUuidSchema.nullable(),
  taskId: normalizedUuidSchema.nullable(),
  title: z.string().max(300).nullable(),
  status: userWorkStatusSchema,
  exportedAt: z.iso.datetime(),
  messages: z.array(exportedThreadMessageSchema),
  artifacts: z.array(exportedThreadArtifactSchema),
})
export type ThreadExportPayload = z.infer<typeof threadExportPayloadSchema>

export const threadExportBundleSchema = threadExportPayloadSchema.extend({
  digestSha256: z.string().regex(/^[a-f0-9]{64}$/),
})
export type ThreadExportBundle = z.infer<typeof threadExportBundleSchema>

export type ThreadExportSourceInput = {
  threadId: string
  workspaceId: string
  environmentId?: string | null
  botId?: string | null
  taskId?: string | null
  title?: string | null
  status: UserWorkStatus
  exportedAt?: string | Date
  messages: ReadonlyArray<{
    messageId: string
    role: 'user' | 'assistant' | 'system'
    text: string
    createdAt: string | Date
    // Internal/sensitive fields that may exist on source records and must be stripped
    runId?: unknown
    rootRunId?: unknown
    apiKey?: unknown
    token?: unknown
  }>
  artifacts: ReadonlyArray<{
    artifactId: string
    group: 'plans' | 'pullRequests' | 'reports' | 'captures'
    title?: string | null
    url?: string | null
    createdAt: string | Date
    runId?: unknown
    secret?: unknown
  }>
  /** Optional secret redactor applied to all exported text and titles before digesting. */
  redactText?: (text: string) => string
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value
}

/**
 * Recursively scan an export bundle for any forbidden internal Run, retired
 * Project, or credential/secret keys.
 */
export function findForbiddenExportKeys(value: unknown, prefix = '', seen = new WeakSet<object>()): string[] {
  if (value === null || value === undefined || typeof value !== 'object') return []
  if (seen.has(value)) return []
  seen.add(value)

  const hits: string[] = []
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      hits.push(...findForbiddenExportKeys(value[i], `${prefix}[${i}]`, seen))
    }
    return hits
  }
  for (const [key, nested] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (FORBIDDEN_EXPORT_KEY_SET.has(key)) hits.push(path)
    hits.push(...findForbiddenExportKeys(nested, path, seen))
  }
  return hits
}

export function assertSafeThreadExportBundle(bundle: unknown): void {
  const hits = findForbiddenExportKeys(bundle)
  if (hits.length > 0) {
    throw new Error(`Thread export bundle contains forbidden key(s): ${hits.join(', ')}`)
  }
}

export function computeThreadExportDigest(payload: ThreadExportPayload): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export function verifyThreadExportDigest(bundle: ThreadExportBundle): boolean {
  const parsed = threadExportBundleSchema.safeParse(bundle)
  if (!parsed.success) return false
  const { digestSha256, ...payload } = parsed.data
  return computeThreadExportDigest(payload) === digestSha256
}

/**
 * Build a deterministic, self-verifying portable Thread export & audit bundle
 * keyed strictly by `threadId` with all internal `Run` / `Project` identifiers
 * and personal credential fields stripped and verified absent.
 */
export function buildThreadExportBundle(input: ThreadExportSourceInput): ThreadExportBundle {
  const redact = input.redactText ?? ((text: string) => text)

  const messages = [...input.messages]
    .map(msg => ({
      messageId: msg.messageId,
      role: msg.role,
      text: redact(msg.text),
      createdAt: toIso(msg.createdAt),
    }))
    .sort((left, right) => {
      const diff = Date.parse(left.createdAt) - Date.parse(right.createdAt)
      return diff !== 0 ? diff : left.messageId.toLowerCase().localeCompare(right.messageId.toLowerCase(), 'en')
    })

  const artifacts = [...input.artifacts]
    .map(art => ({
      artifactId: art.artifactId,
      group: art.group,
      title: art.title ? redact(art.title) : null,
      url: art.url ?? null,
      createdAt: toIso(art.createdAt),
    }))
    .sort((left, right) => {
      const diff = Date.parse(left.createdAt) - Date.parse(right.createdAt)
      return diff !== 0 ? diff : left.artifactId.toLowerCase().localeCompare(right.artifactId.toLowerCase(), 'en')
    })

  const payload = threadExportPayloadSchema.parse({
    version: 1,
    threadId: input.threadId,
    workspaceId: input.workspaceId,
    environmentId: input.environmentId ?? null,
    botId: input.botId ?? null,
    taskId: input.taskId ?? null,
    title: input.title ? redact(input.title) : null,
    status: input.status,
    exportedAt: input.exportedAt ? toIso(input.exportedAt) : new Date().toISOString(),
    messages,
    artifacts,
  })

  const bundle = threadExportBundleSchema.parse({
    ...payload,
    digestSha256: computeThreadExportDigest(payload),
  })

  assertSafeThreadExportBundle(bundle)
  return bundle
}

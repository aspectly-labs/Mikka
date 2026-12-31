import { z } from 'zod'
import { catalogueToolDisplayName } from '@/lib/coordinator/tool-metadata'
import { mcpToolName } from './connection-contracts'

export const discoverMcpToolsSchema = z.strictObject({
  scope: z.enum(['personal', 'workspace']).default('personal'),
  workspaceId: z.uuid().optional(),
  timeoutMs: z.number().int().min(1_000).max(25_000).default(10_000),
}).refine(
  value => value.scope !== 'workspace' || value.workspaceId !== undefined,
  { message: 'workspaceId is required for workspace MCP servers', path: ['workspaceId'] },
)
export type DiscoverMcpToolsInput = z.infer<typeof discoverMcpToolsSchema>

export const batchUpdateMcpToolsSchema = z.strictObject({
  scope: z.enum(['personal', 'workspace']).default('personal'),
  workspaceId: z.uuid().optional(),
  tools: z.array(z.strictObject({
    name: mcpToolName,
    enabled: z.boolean(),
    expectedEnabled: z.boolean().optional(),
  })).min(1).max(200),
}).refine(
  value => value.scope !== 'workspace' || value.workspaceId !== undefined,
  { message: 'workspaceId is required for workspace MCP servers', path: ['workspaceId'] },
).refine(
  value => new Set(value.tools.map(tool => tool.name)).size === value.tools.length,
  { message: 'Duplicate tool names are not allowed', path: ['tools'] },
)
export type BatchUpdateMcpToolsInput = z.infer<typeof batchUpdateMcpToolsSchema>

export const attachBotMcpSchema = z.strictObject({
  serverId: z.uuid(),
  scope: z.enum(['personal', 'workspace']),
  attached: z.boolean(),
})
export type AttachBotMcpInput = z.infer<typeof attachBotMcpSchema>

export interface NormalizedMcpToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface DiscoveredMcpTool {
  name: string
  displayName: string
  description: string
  enabled: boolean
  available: boolean
  inputSchema: Record<string, unknown>
  schemaTruncated?: boolean
  annotations?: NormalizedMcpToolAnnotations
}

const MAX_SCHEMA_DEPTH = 8
const MAX_SCHEMA_KEYS = 64
const MAX_SCHEMA_NODES = 256
const MAX_SCHEMA_ARRAY = 64
const MAX_STRING_LENGTH = 1_000
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_SCHEMA_KEYS = new Set([
  'type', 'properties', 'required', 'items', 'enum', 'const',
  'description', 'title', 'default', 'minimum', 'maximum',
  'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength',
  'minItems', 'maxItems', 'pattern', 'format', 'additionalProperties',
  'anyOf', 'oneOf', 'allOf',
])

function sanitizeText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  return value.replaceAll('\0', '').slice(0, maxLength)
}

function sanitizeJsonValue(
  value: unknown,
  depth: number,
  state: { nodes: number; truncated: boolean },
  seen: WeakSet<object>,
  filterSchemaKeys: boolean,
): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const clean = value.replaceAll('\0', '')
    if (clean.length > MAX_STRING_LENGTH) {
      state.truncated = true
      return clean.slice(0, MAX_STRING_LENGTH)
    }
    return clean
  }
  if (typeof value !== 'object') return undefined
  if (depth >= MAX_SCHEMA_DEPTH || state.nodes >= MAX_SCHEMA_NODES || seen.has(value)) {
    state.truncated = true
    return undefined
  }
  seen.add(value)
  state.nodes += 1
  if (Array.isArray(value)) {
    const limit = Math.min(value.length, MAX_SCHEMA_ARRAY)
    if (value.length > MAX_SCHEMA_ARRAY) state.truncated = true
    const out: unknown[] = []
    for (let i = 0; i < limit; i += 1) {
      const item = sanitizeJsonValue(value[i], depth + 1, state, seen, filterSchemaKeys)
      if (item !== undefined) out.push(item)
    }
    seen.delete(value)
    return out
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  let kept = 0
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key) || key.length > 128) continue
    if (filterSchemaKeys && !ALLOWED_SCHEMA_KEYS.has(key)) continue
    if (kept >= MAX_SCHEMA_KEYS) { state.truncated = true; break }
    const childFilter = key === 'properties' ? false : key === 'default' || key === 'enum' || key === 'const' ? false : filterSchemaKeys
    const normalized = key === 'properties' && entry && typeof entry === 'object' && !Array.isArray(entry)
      ? sanitizePropertyMap(entry as Record<string, unknown>, depth + 1, state, seen)
      : sanitizeJsonValue(entry, depth + 1, state, seen, childFilter)
    if (normalized !== undefined) {
      out[key] = normalized
      kept += 1
    }
  }
  seen.delete(value)
  return { ...out }
}

function sanitizePropertyMap(
  properties: Record<string, unknown>,
  depth: number,
  state: { nodes: number; truncated: boolean },
  seen: WeakSet<object>,
): Record<string, unknown> {
  if (depth >= MAX_SCHEMA_DEPTH || state.nodes >= MAX_SCHEMA_NODES || seen.has(properties)) {
    state.truncated = true
    return {}
  }
  seen.add(properties)
  state.nodes += 1
  const out: Record<string, unknown> = {}
  let kept = 0
  for (const [propName, propSchema] of Object.entries(properties)) {
    if (FORBIDDEN_KEYS.has(propName) || propName.length > 128) continue
    if (kept >= MAX_SCHEMA_KEYS) { state.truncated = true; break }
    const clean = sanitizeJsonValue(propSchema, depth + 1, state, seen, true)
    if (clean && typeof clean === 'object' && !Array.isArray(clean)) {
      out[propName] = clean
      kept += 1
    }
  }
  seen.delete(properties)
  return out
}

/**
 * Safely normalizes an untrusted MCP tool JSON Schema into a bounded, plain
 * JSON-serializable object schema free of prototype-pollution keys or cycles.
 */
export function normalizeMcpInputSchema(raw: unknown): { schema: Record<string, unknown>; truncated: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { schema: { type: 'object', properties: {} }, truncated: false }
  }
  const state = { nodes: 0, truncated: false }
  const normalized = sanitizeJsonValue(raw, 0, state, new WeakSet<object>(), true)
  const record = normalized && typeof normalized === 'object' && !Array.isArray(normalized)
    ? (normalized as Record<string, unknown>)
    : {}
  const schema: Record<string, unknown> = {
    type: typeof record.type === 'string' ? record.type : 'object',
    ...record,
  }
  return { schema, truncated: state.truncated }
}

function normalizeAnnotations(raw: unknown): NormalizedMcpToolAnnotations | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const source = raw as Record<string, unknown>
  const out: NormalizedMcpToolAnnotations = {}
  if (typeof source.readOnlyHint === 'boolean') out.readOnlyHint = source.readOnlyHint
  if (typeof source.destructiveHint === 'boolean') out.destructiveHint = source.destructiveHint
  if (typeof source.idempotentHint === 'boolean') out.idempotentHint = source.idempotentHint
  if (typeof source.openWorldHint === 'boolean') out.openWorldHint = source.openWorldHint
  return Object.keys(out).length ? out : undefined
}

export function normalizeDiscoveredTool(
  raw: unknown,
  existingEnabled: ReadonlyMap<string, boolean>,
): DiscoveredMcpTool | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entry = raw as Record<string, unknown>
  const parsedName = mcpToolName.safeParse(entry.name)
  if (!parsedName.success) return null
  const name = parsedName.data
  const displayName = sanitizeText(
    entry.displayName ?? catalogueToolDisplayName({
      name,
      title: typeof entry.title === 'string' ? entry.title : undefined,
      annotations: entry.annotations && typeof entry.annotations === 'object'
        ? { title: typeof (entry.annotations as { title?: unknown }).title === 'string' ? (entry.annotations as { title: string }).title : undefined }
        : undefined,
    }),
    200,
  ) || name
  const description = sanitizeText(entry.description, 4_000)
  const { schema, truncated } = normalizeMcpInputSchema(entry.inputSchema)
  const annotations = normalizeAnnotations(entry.annotations)
  return {
    name,
    displayName,
    description,
    enabled: existingEnabled.get(name) ?? true,
    available: true,
    inputSchema: schema,
    ...(truncated ? { schemaTruncated: true } : {}),
    ...(annotations ? { annotations } : {}),
  }
}

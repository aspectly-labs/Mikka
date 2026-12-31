import { z } from 'zod'

/** SEP-1865 MCP Apps wire constants, matching Mikka-frontend/packages/client/src/mcp-app-protocol.ts. */
export const MCP_APP_PROTOCOL_VERSION = '2026-01-26'
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app' as const
export const MAX_PREVIEW_BYTES = 262_144
export const MAX_UI_RESOURCE_URI_LENGTH = 2048

export type McpAppCspConfig = {
  connectDomains?: string[]
  resourceDomains?: string[]
}

export type McpAppDescriptor = {
  resourceUri: string
  mimeType: typeof MCP_APP_MIME_TYPE
  html?: string
  toolInput?: Record<string, unknown>
  toolResult?: unknown
  csp?: McpAppCspConfig
}

export type McpToolUiMeta = {
  resourceUri: string
  mimeType: typeof MCP_APP_MIME_TYPE
  visibility?: ('model' | 'app')[]
}

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f || /\s/.test(value[i])) return true
  }
  return false
}

/** Strict SEP-1865 ui:// URI validation (never allows http/https/file/data/javascript). */
export function isValidUiResourceUri(uri: string): boolean {
  const trimmed = uri.trim()
  if (!trimmed.startsWith('ui://') || trimmed.length > MAX_UI_RESOURCE_URI_LENGTH || hasControlOrSpace(trimmed)) {
    return false
  }
  const parsed = URL.parse(trimmed)
  return Boolean(parsed && parsed.protocol === 'ui:' && (parsed.host || parsed.pathname.length > 1))
}

/** Strict HTTPS origin validation for MCP App CSP directives (no wildcards, paths, userinfo or http). */
export function isSafeHttpsOrigin(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('*') || hasControlOrSpace(trimmed)) return false
  const parsed = URL.parse(trimmed)
  if (!parsed || parsed.protocol !== 'https:' || parsed.origin === 'null') return false
  let end = trimmed.length
  while (end > 0 && trimmed[end - 1] === '/') end -= 1
  return parsed.origin === trimmed.slice(0, end)
}

export function sanitizeCspDomains(domains?: readonly string[]): string[] {
  if (!domains?.length) return []
  const seen = new Set<string>()
  for (const raw of domains) {
    if (!isSafeHttpsOrigin(raw)) continue
    const parsed = URL.parse(raw.trim())
    if (parsed) seen.add(parsed.origin)
  }
  return [...seen]
}

export function normalizeMcpAppCsp(csp?: McpAppCspConfig): McpAppCspConfig | undefined {
  if (!csp) return undefined
  const connectDomains = sanitizeCspDomains(csp.connectDomains)
  const resourceDomains = sanitizeCspDomains(csp.resourceDomains)
  if (!connectDomains.length && !resourceDomains.length) return undefined
  return {
    ...(connectDomains.length ? { connectDomains } : {}),
    ...(resourceDomains.length ? { resourceDomains } : {}),
  }
}

export function buildMcpAppCsp(csp?: McpAppCspConfig): string {
  const connect = sanitizeCspDomains(csp?.connectDomains)
  const resources = sanitizeCspDomains(csp?.resourceDomains)
  const extra = resources.length ? ' ' + resources.join(' ') : ''
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    `style-src 'unsafe-inline'${extra}`,
    `img-src data: blob:${extra}`,
    `font-src data:${extra}`,
    `connect-src ${connect.length ? connect.join(' ') : "'none'"}`,
    "form-action 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "media-src 'none'",
  ].join('; ')
}

export const mcpAppCspSchema = z.object({
  connectDomains: z.array(z.string()).max(32).optional(),
  resourceDomains: z.array(z.string()).max(32).optional(),
})

const uiResourceUriSchema = z.string().refine(isValidUiResourceUri, 'Invalid ui:// resource URI')

const directDescriptorSchema = z.object({
  resourceUri: uiResourceUriSchema,
  mimeType: z.literal(MCP_APP_MIME_TYPE).optional(),
  html: z.string().optional(),
  toolInput: z.record(z.string(), z.unknown()).optional(),
  toolResult: z.unknown().optional(),
  csp: mcpAppCspSchema.optional(),
})

const metaEnvelopeSchema = z.object({
  _meta: z.object({
    ui: z.object({
      resourceUri: uiResourceUriSchema,
      mimeType: z.literal(MCP_APP_MIME_TYPE).optional(),
      html: z.string().optional(),
      csp: mcpAppCspSchema.optional(),
    }),
  }),
  toolInput: z.record(z.string(), z.unknown()).optional(),
  toolResult: z.unknown().optional(),
})

/** Parse direct or SEP-1865 `_meta.ui` MCP App descriptors, dropping untrusted fields like `sandboxProxyOrigin`. */
export function parseMcpAppDescriptor(raw: unknown): McpAppDescriptor | null {
  const direct = directDescriptorSchema.safeParse(raw)
  if (direct.success) {
    const value = direct.data
    const csp = normalizeMcpAppCsp(value.csp)
    return {
      resourceUri: value.resourceUri.trim(),
      mimeType: MCP_APP_MIME_TYPE,
      ...(value.html !== undefined ? { html: value.html } : {}),
      ...(value.toolInput !== undefined ? { toolInput: value.toolInput } : {}),
      ...(value.toolResult !== undefined ? { toolResult: value.toolResult } : {}),
      ...(csp ? { csp } : {}),
    }
  }
  const enveloped = metaEnvelopeSchema.safeParse(raw)
  if (!enveloped.success) return null
  const ui = enveloped.data._meta.ui
  const csp = normalizeMcpAppCsp(ui.csp)
  return {
    resourceUri: ui.resourceUri.trim(),
    mimeType: MCP_APP_MIME_TYPE,
    ...(ui.html !== undefined ? { html: ui.html } : {}),
    ...(enveloped.data.toolInput !== undefined ? { toolInput: enveloped.data.toolInput } : {}),
    ...(enveloped.data.toolResult !== undefined ? { toolResult: enveloped.data.toolResult } : {}),
    ...(csp ? { csp } : {}),
  }
}

const visibilitySchema = z.array(z.enum(['model', 'app'])).min(1).max(2)

/** Extract validated SEP-1865 `_meta.ui` metadata from an MCP tool descriptor or call result. */
export function extractMcpToolUiMeta(meta: unknown): McpToolUiMeta | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined
  const record = meta as Record<string, unknown>
  const nested = record.ui && typeof record.ui === 'object' && !Array.isArray(record.ui)
    ? record.ui as Record<string, unknown>
    : undefined
  const candidateUri = typeof nested?.resourceUri === 'string'
    ? nested.resourceUri
    : typeof record['ui/resourceUri'] === 'string'
      ? record['ui/resourceUri']
      : undefined
  if (!candidateUri || !isValidUiResourceUri(candidateUri)) return undefined
  const visibility = visibilitySchema.safeParse(nested?.visibility)
  return {
    resourceUri: candidateUri.trim(),
    mimeType: MCP_APP_MIME_TYPE,
    ...(visibility.success ? { visibility: visibility.data } : {}),
  }
}

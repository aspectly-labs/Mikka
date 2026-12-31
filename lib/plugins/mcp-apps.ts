import { createHash } from 'node:crypto'
import {
  buildMcpAppCsp,
  extractMcpToolUiMeta,
  isValidUiResourceUri,
  MAX_PREVIEW_BYTES,
  MCP_APP_MIME_TYPE,
  normalizeMcpAppCsp,
  type McpAppCspConfig,
} from '@/lib/genui/mcp-app'
import { sanitizeHtmlWidget, utf8ByteLength } from '@/lib/genui/sanitize'
import { PluginError } from './contracts'

export type McpAppResourceResult = {
  resourceUri: string
  mimeType: typeof MCP_APP_MIME_TYPE
  html: string
  byteLength: number
  fingerprint: string
  cspHeader: string
  csp?: McpAppCspConfig
}

const MAX_BASE64_CHARS = Math.ceil((MAX_PREVIEW_BYTES * 4) / 3) + 16

/** Parse and strictly enforce the SEP-1865 `ui://` scheme before any MCP server lookup or fetch. */
export function parseUiResourceUri(raw: unknown): string {
  if (typeof raw !== 'string' || !isValidUiResourceUri(raw)) {
    throw new PluginError('invalidMcpResourceUri', 400)
  }
  return raw.trim()
}

function isMcpAppMimeType(mimeType: unknown): boolean {
  if (typeof mimeType !== 'string') return false
  const normalized = mimeType.trim().toLowerCase().replace(/\s*;\s*/g, ';')
  return normalized === MCP_APP_MIME_TYPE
}

function extractCspFromMeta(meta: unknown): McpAppCspConfig | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined
  const record = meta as Record<string, unknown>
  const ui = record.ui && typeof record.ui === 'object' && !Array.isArray(record.ui)
    ? record.ui as Record<string, unknown>
    : undefined
  const rawCsp = ui?.csp && typeof ui.csp === 'object' && !Array.isArray(ui.csp)
    ? ui.csp as Record<string, unknown>
    : undefined
  if (!rawCsp) return undefined
  return normalizeMcpAppCsp({
    connectDomains: Array.isArray(rawCsp.connectDomains) ? rawCsp.connectDomains.filter((d): d is string => typeof d === 'string') : undefined,
    resourceDomains: Array.isArray(rawCsp.resourceDomains) ? rawCsp.resourceDomains.filter((d): d is string => typeof d === 'string') : undefined,
  })
}

/** Expose validated SEP-1865 `_meta.ui.resourceUri` on MCP tool descriptors while stripping invalid URIs and host overrides. */
export function normalizeMcpToolDescriptor<T extends Record<string, unknown>>(entry: T): T {
  const uiMeta = extractMcpToolUiMeta(entry._meta)
  if (!uiMeta) {
    if (!('_meta' in entry)) return entry
    const { _meta: _dropped, ...rest } = entry
    return rest as T
  }
  return { ...entry, _meta: { ui: uiMeta } }
}

/** Preserve validated SEP-1865 `_meta.ui.resourceUri` + strict HTTPS-only CSP on MCP tool call results; strip invalid `_meta.ui` entries. */
export function normalizeMcpCallResult<T extends Record<string, unknown>>(result: T): T {
  const uiMeta = extractMcpToolUiMeta(result._meta)
  if (!uiMeta) {
    if (!result._meta || typeof result._meta !== 'object' || Array.isArray(result._meta)) return result
    const meta = result._meta as Record<string, unknown>
    if (!('ui' in meta) && !('ui/resourceUri' in meta)) return result
    const { ui: _ui, 'ui/resourceUri': _legacy, ...restMeta } = meta
    if (!Object.keys(restMeta).length) {
      const { _meta: _dropped, ...rest } = result
      return rest as T
    }
    return { ...result, _meta: restMeta }
  }
  const csp = extractCspFromMeta(result._meta)
  return {
    ...result,
    _meta: {
      ui: {
        resourceUri: uiMeta.resourceUri,
        mimeType: MCP_APP_MIME_TYPE,
        ...(csp ? { csp } : {}),
      },
    },
  }
}

/** Validate, redact, sanitize, size-bound, and fingerprint an MCP `resources/read` response for a `ui://` app. */
export function normalizeMcpAppResourceResponse(
  uri: string,
  raw: unknown,
  redactHtml?: (html: string) => string,
): McpAppResourceResult {
  const resourceUri = parseUiResourceUri(uri)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PluginError('mcpAppResourceInvalid', 502)
  }
  const contents = (raw as { contents?: unknown }).contents
  if (!Array.isArray(contents) || !contents.length) {
    throw new PluginError('mcpAppResourceNotFound', 404)
  }
  const matched = contents.find(item =>
    item && typeof item === 'object' && !Array.isArray(item) && (item as { uri?: unknown }).uri === resourceUri,
  )
  if (!matched || typeof matched !== 'object' || Array.isArray(matched)) {
    throw new PluginError('mcpAppResourceNotFound', 404)
  }
  const entry = matched as { mimeType?: unknown; text?: unknown; blob?: unknown; _meta?: unknown }
  if (!isMcpAppMimeType(entry.mimeType)) {
    throw new PluginError('mcpAppMimeTypeInvalid', 422)
  }
  let rawHtml: string
  if (typeof entry.text === 'string') {
    rawHtml = entry.text
  } else if (typeof entry.blob === 'string') {
    if (entry.blob.length > MAX_BASE64_CHARS) throw new PluginError('mcpAppResourceTooLarge', 413)
    rawHtml = Buffer.from(entry.blob, 'base64').toString('utf8')
  } else {
    throw new PluginError('mcpAppResourceInvalid', 502)
  }
  if (utf8ByteLength(rawHtml) > MAX_PREVIEW_BYTES) {
    throw new PluginError('mcpAppResourceTooLarge', 413)
  }
  const redactedHtml = redactHtml ? redactHtml(rawHtml) : rawHtml
  const sanitized = sanitizeHtmlWidget(redactedHtml, { interactive: true })
  if (!sanitized.ok) {
    throw new PluginError(sanitized.reason === 'too_large' ? 'mcpAppResourceTooLarge' : 'mcpAppResourceInvalid', sanitized.reason === 'too_large' ? 413 : 422)
  }
  const csp = extractCspFromMeta(entry._meta) ?? extractCspFromMeta((raw as { _meta?: unknown })._meta)
  const cspHeader = buildMcpAppCsp(csp)
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ html: sanitized.html, csp: csp ?? null }))
    .digest('base64url')
  return {
    resourceUri,
    mimeType: MCP_APP_MIME_TYPE,
    html: sanitized.html,
    byteLength: sanitized.byteLength,
    fingerprint,
    cspHeader,
    ...(csp ? { csp } : {}),
  }
}

const RESOURCE_ERROR_STATUS: Record<string, number> = {
  invalidMcpResourceUri: 400,
  mcpAppResourceNotFound: 404,
  mcpAppResourceTooLarge: 413,
  mcpAppMimeTypeInvalid: 422,
  mcpAppResourceInvalid: 502,
  mcpNeedsConnect: 403,
  mcpNotEnabledForExecution: 403,
  mcpNotFound: 404,
  mcpConnectionChanged: 409,
  workspaceAccessDenied: 403,
}

/** Throw a typed PluginError when a resource command returned an error envelope. */
export function unwrapMcpAppResource(result: McpAppResourceResult | { error: string }): McpAppResourceResult {
  if ('error' in result) {
    throw new PluginError(result.error, RESOURCE_ERROR_STATUS[result.error] ?? 503)
  }
  return result
}

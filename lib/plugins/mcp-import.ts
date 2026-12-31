import { z } from 'zod'
import {
  createMcpSchema,
  createWorkspaceMcpSchema,
  mcpServerKey,
  PluginError,
} from './contracts'
import type { PersonalPluginStore } from './store'
import type { WorkspaceMcpServers } from './workspace-servers'

const FORBIDDEN_SERVER_NAMES = new Set(['__proto__', 'constructor', 'prototype'])

const rawEntrySchema = z.object({
  url: z.string().max(2_048).optional(),
  transport: z.enum(['http', 'sse', 'stdio', 'streamable-http']).optional(),
  type: z.enum(['http', 'sse', 'stdio', 'streamable-http']).optional(),
  headers: z.record(z.string().max(128), z.string().max(4_096)).optional(),
  command: z.string().max(512).optional(),
  args: z.array(z.string().max(1_024)).max(64).optional(),
  cwd: z.string().max(1_024).optional(),
  env: z.record(z.string().max(128), z.string().max(4_096)).optional(),
  enabled: z.boolean().optional(),
  disabled: z.boolean().optional(),
  environmentId: z.uuid().nullable().optional(),
}).strict()

export const mcpJsonImportBodySchema = z.strictObject({
  mcpServers: z.record(z.string().trim().min(1).max(80), rawEntrySchema)
    .refine(entries => Object.keys(entries).length >= 1 && Object.keys(entries).length <= 50, {
      message: 'Expected between 1 and 50 MCP server entries',
    })
    .refine(entries => Object.keys(entries).every(key => !FORBIDDEN_SERVER_NAMES.has(key)), {
      message: 'Forbidden server name',
    }),
  dryRun: z.boolean().default(false),
})
export type McpJsonImportInput = z.infer<typeof mcpJsonImportBodySchema>

type RawMcpEntry = z.infer<typeof rawEntrySchema>

export interface McpImportSummary {
  dryRun: boolean
  importedCount: number
  skippedCount: number
  rejectedCount: number
  imported: { id: string | null; name: string; transport: 'http' | 'sse' | 'stdio'; authKind?: string }[]
  skipped: { name: string; reason: 'alreadyExists' }[]
  rejected: { name: string; reason: string }[]
}

function normalizedTransport(entry: RawMcpEntry): 'http' | 'sse' | 'stdio' {
  const raw = entry.transport ?? entry.type
  if (raw === 'streamable-http' || raw === 'http') return 'http'
  if (raw === 'sse') return 'sse'
  if (raw === 'stdio') return 'stdio'
  return entry.command ? 'stdio' : 'http'
}

function parseEntryForPersonal(name: string, entry: RawMcpEntry) {
  const transport = normalizedTransport(entry)
  const enabled = entry.enabled ?? (entry.disabled !== undefined ? !entry.disabled : true)
  const candidate = transport === 'stdio'
    ? {
        name,
        transport: 'stdio' as const,
        command: entry.command,
        args: entry.args ?? [],
        ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
        ...(entry.env && Object.keys(entry.env).length ? { env: entry.env } : {}),
        enabled,
      }
    : {
        name,
        url: entry.url,
        transport,
        ...(entry.headers && Object.keys(entry.headers).length ? { headers: entry.headers } : {}),
        enabled,
      }
  return createMcpSchema.safeParse(candidate)
}

function parseEntryForWorkspace(name: string, entry: RawMcpEntry) {
  const transport = normalizedTransport(entry)
  if (transport === 'stdio') {
    return { success: false as const, reason: 'stdioNotAllowedInWorkspace' }
  }
  const enabled = entry.enabled ?? (entry.disabled !== undefined ? !entry.disabled : true)
  const parsed = createWorkspaceMcpSchema.safeParse({
    name,
    url: entry.url,
    transport,
    ...(entry.headers && Object.keys(entry.headers).length ? { headers: entry.headers } : {}),
    ...(entry.environmentId !== undefined ? { environmentId: entry.environmentId } : {}),
    enabled,
  })
  return parsed.success
    ? { success: true as const, data: parsed.data }
    : { success: false as const, reason: 'invalidServerConfig' }
}

/**
 * Imports a standard `.mcp.json` (`{ "mcpServers": { ... } }`) into the caller's
 * Personal account-wide MCP installations (`personal_mcp_servers`). Never echoes
 * back credentials, headers, or env values in responses.
 */
export async function importPersonalMcpJson(
  userId: string,
  rawInput: McpJsonImportInput,
  store: Pick<PersonalPluginStore, 'listMcp' | 'createMcp'>,
): Promise<McpImportSummary> {
  const input = mcpJsonImportBodySchema.parse(rawInput)
  const existing = await store.listMcp(userId)
  const existingNames = new Set(existing.map(server => server.name.trim().toLowerCase()))

  const imported: McpImportSummary['imported'] = []
  const skipped: McpImportSummary['skipped'] = []
  const rejected: McpImportSummary['rejected'] = []

  for (const [rawName, entry] of Object.entries(input.mcpServers)) {
    const name = rawName.trim()
    const key = name.toLowerCase()
    if (existingNames.has(key)) {
      skipped.push({ name, reason: 'alreadyExists' })
      continue
    }
    const parsed = parseEntryForPersonal(name, entry)
    if (!parsed.success) {
      rejected.push({ name, reason: 'invalidServerConfig' })
      continue
    }
    if (input.dryRun) {
      imported.push({ id: null, name: parsed.data.name, transport: parsed.data.transport })
      existingNames.add(key)
      continue
    }
    try {
      const created = await store.createMcp(userId, parsed.data)
      imported.push({ id: created.id, name: created.name, transport: created.transport, authKind: created.authKind })
      existingNames.add(key)
    } catch (error) {
      if (error instanceof PluginError && error.status === 403) throw error
      rejected.push({ name, reason: error instanceof PluginError ? error.code : 'mcpImportFailed' })
    }
  }

  return {
    dryRun: input.dryRun,
    importedCount: imported.length,
    skippedCount: skipped.length,
    rejectedCount: rejected.length,
    imported,
    skipped,
    rejected,
  }
}

/**
 * Imports a standard `.mcp.json` (`{ "mcpServers": { ... } }`) into a shared
 * Workspace's MCP servers (`workspace_mcp_servers`). Rejects personal workspaces
 * (HTTP 403) and local `stdio` entries cleanly while enforcing active membership.
 */
export async function importWorkspaceMcpJson(
  userId: string,
  workspaceId: string,
  rawInput: McpJsonImportInput,
  store: Pick<WorkspaceMcpServers, 'list' | 'create'>,
): Promise<McpImportSummary> {
  const input = mcpJsonImportBodySchema.parse(rawInput)
  const existing = await store.list(userId, workspaceId)
  if (!existing.canAdd || existing.workspaceKind !== 'team') {
    throw new PluginError('workspaceAccessDenied', 403)
  }
  const existingNames = new Set(existing.servers.map(server => server.name.trim().toLowerCase()))
  const existingKeys = new Set(existing.servers.map(server => server.serverKey.toLowerCase()))

  const imported: McpImportSummary['imported'] = []
  const skipped: McpImportSummary['skipped'] = []
  const rejected: McpImportSummary['rejected'] = []

  for (const [rawName, entry] of Object.entries(input.mcpServers)) {
    const name = rawName.trim()
    const keyLower = name.toLowerCase()
    const derivedKey = mcpServerKey(name)
    if (existingNames.has(keyLower) || existingKeys.has(derivedKey)) {
      skipped.push({ name, reason: 'alreadyExists' })
      continue
    }
    const parsed = parseEntryForWorkspace(name, entry)
    if (!parsed.success) {
      rejected.push({ name, reason: parsed.reason })
      continue
    }
    if (input.dryRun) {
      imported.push({ id: null, name: parsed.data.name, transport: parsed.data.transport })
      existingNames.add(keyLower)
      existingKeys.add(derivedKey)
      continue
    }
    try {
      const created = await store.create(userId, workspaceId, parsed.data)
      imported.push({ id: created.id, name: created.name, transport: created.transport, authKind: created.authKind })
      existingNames.add(keyLower)
      existingKeys.add(created.serverKey.toLowerCase())
    } catch (error) {
      if (error instanceof PluginError && error.status === 403) throw error
      rejected.push({ name, reason: error instanceof PluginError ? error.code : 'mcpImportFailed' })
    }
  }

  return {
    dryRun: input.dryRun,
    importedCount: imported.length,
    skippedCount: skipped.length,
    rejectedCount: rejected.length,
    imported,
    skipped,
    rejected,
  }
}

import type { Pool } from 'pg'
import { PluginError } from './contracts'
import type { McpConnectionStatus } from './connection-contracts'
import { mcpFailure, runMcpCommand, type McpDependencies } from './mcp'
import {
  batchUpdateMcpToolsSchema,
  discoverMcpToolsSchema,
  normalizeDiscoveredTool,
  type AttachBotMcpInput,
  type BatchUpdateMcpToolsInput,
  type DiscoveredMcpTool,
  type DiscoverMcpToolsInput,
} from './mcp-schema'
import { BotMcpService, type BotMcpAttachmentView, type BotReader } from './bot-mcp'
import type { PersonalPluginStore } from './store'
import { saveToolSnapshot } from './tool-snapshot'
import type { WorkspaceMcpServers } from './workspace-servers'
import { withPoolTransaction } from '../db/pool-transaction'
import { ownerIntegrationSettingsChanged, workspaceListChanged } from '@/lib/live/lists'

export type { BotMcpAttachmentView } from './bot-mcp'

export interface DiscoverMcpToolsResult {
  serverId: string
  scope: 'personal' | 'workspace'
  status: McpConnectionStatus
  discoveredAt: string
  durationMs: number
  failureReason: string | null
  tools: DiscoveredMcpTool[]
}

const MAX_DISCOVERY_PAGES = 20

export class McpDiscoveryService {
  private readonly botMcp: BotMcpService

  constructor(
    readonly pool: Pool,
    readonly personal: Pick<PersonalPluginStore, 'listMcp' | 'mcpConnection' | 'membership'>,
    readonly workspaceServers: Pick<WorkspaceMcpServers, 'member' | 'detail' | 'connection'>,
    readonly dependencies: McpDependencies = {},
    readBot?: BotReader,
  ) {
    this.botMcp = new BotMcpService(pool, personal.membership, readBot)
  }

  private async resolveWorkspaceServerTarget(userId: string, workspaceId: string, serverId: string) {
    const detail = await this.workspaceServers.detail(userId, workspaceId, serverId)
    if (!detail.enabled) return { enabled: false as const, revision: detail.revision }
    const connection = await this.workspaceServers.connection(userId, workspaceId, {
      id: detail.id,
      name: detail.name,
      revision: detail.revision,
      ownerId: userId,
      grantId: null,
      source: 'workspace',
      mode: detail.connectionMode,
    })
    return {
      enabled: true as const,
      revision: detail.revision,
      connectionMode: detail.connectionMode,
      target: {
        url: connection.url,
        transport: connection.transport,
        headers: connection.headers,
        secrets: [...Object.values(connection.headers), connection.url],
      },
    }
  }

  private async paginateDiscovery(
    resolveTarget: () => Promise<{ url: string; transport: 'http' | 'sse'; headers: Record<string, string>; secrets: string[] }>,
    timeoutMs: number,
    existingEnabled: ReadonlyMap<string, boolean>,
  ): Promise<{ status: 'connected' | 'needs_connect' | 'check_failed'; failureReason: string | null; tools: DiscoveredMcpTool[] }> {
    const tools: DiscoveredMcpTool[] = []
    const seenNames = new Set<string>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    let failureReason: string | null = null
    let status: 'connected' | 'needs_connect' | 'check_failed' = 'connected'
    const deadline = Date.now() + timeoutMs

    for (let page = 0; page < MAX_DISCOVERY_PAGES; page += 1) {
      const remaining = Math.max(1_000, deadline - Date.now())
      if (Date.now() > deadline && page > 0) {
        status = 'check_failed'
        failureReason = 'discoveryTimeout'
        break
      }
      const result = await runMcpCommand(resolveTarget, cursor ? { cursor } : {}, this.dependencies, {
        timeoutMs: remaining,
        code: error => {
          const failure = mcpFailure(error, 'list')
          status = failure.status === 401 || (error instanceof PluginError && error.code === 'mcpNeedsConnect')
            ? 'needs_connect'
            : 'check_failed'
          failureReason = error instanceof PluginError
            ? error.code
            : [failure.reason, failure.status].filter(Boolean).join(':') || 'mcpUnavailable'
          return 'mcpUnavailable'
        },
      }) as { tools?: unknown; nextCursor?: unknown; error?: string }

      if ('error' in result && result.error) {
        if (status === 'connected') status = 'check_failed'
        failureReason ??= result.error
        break
      }
      if (!Array.isArray(result.tools)) {
        status = 'check_failed'
        failureReason = 'invalidToolCatalogue'
        break
      }
      for (const rawTool of result.tools) {
        const normalized = normalizeDiscoveredTool(rawTool, existingEnabled)
        if (!normalized) {
          status = 'check_failed'
          failureReason = 'invalidToolCatalogue'
          break
        }
        if (!seenNames.has(normalized.name)) {
          seenNames.add(normalized.name)
          tools.push(normalized)
        }
      }
      if (status !== 'connected') break
      const next = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null
      if (!next) break
      if (cursors.has(next) || page === MAX_DISCOVERY_PAGES - 1) {
        status = 'check_failed'
        failureReason = 'toolCatalogueIncomplete'
        break
      }
      cursors.add(next)
      cursor = next
    }
    return { status, failureReason, tools }
  }

  /**
   * Discovers tools from a connected personal or workspace MCP server with bounded timeout,
   * safe JSON Schema normalization, and durable snapshot persistence (preserving user toggles).
   */
  async discoverTools(userId: string, serverId: string, rawInput: DiscoverMcpToolsInput): Promise<DiscoverMcpToolsResult> {
    const input = discoverMcpToolsSchema.parse(rawInput)
    const startedAt = Date.now()
    if (input.scope === 'workspace') return this.discoverWorkspaceTools(userId, serverId, input.workspaceId!, input.timeoutMs, startedAt)

    const installation = (await this.personal.listMcp(userId)).find(row => row.id === serverId)
    if (!installation) throw new PluginError('mcpNotFound', 404)
    if (!installation.enabled) {
      return { serverId, scope: 'personal', status: 'disabled', discoveredAt: new Date().toISOString(), durationMs: Date.now() - startedAt, failureReason: null, tools: [] }
    }
    if (installation.transport === 'stdio') throw new PluginError('mcpCheckRequiresDevice', 409)
    const { rows: existingRows } = await this.pool.query<{ tool_name: string; enabled: boolean }>(
      'SELECT tool_name,enabled FROM mcp_server_tools WHERE server_id=$1',
      [serverId],
    )
    const existingEnabled = new Map(existingRows.map(row => [row.tool_name, row.enabled]))
    const discovered = await this.paginateDiscovery(async () => {
      const connection = await this.personal.mcpConnection(userId, serverId, installation.revision)
      if (connection.transport === 'stdio') throw new PluginError('mcpCheckRequiresDevice', 409)
      return {
        url: connection.url,
        transport: connection.transport,
        headers: connection.headers,
        secrets: [...Object.values(connection.headers), connection.url],
      }
    }, input.timeoutMs, existingEnabled)

    await withPoolTransaction(this.pool, async client => {
      const { rows: [current] } = await client.query<{ revision: number }>(
        'SELECT revision FROM personal_mcp_servers WHERE id=$1 AND user_id=$2 FOR UPDATE',
        [serverId, userId],
      )
      if (!current || current.revision !== installation.revision) throw new PluginError('mcpConnectionChanged', 409)
      await saveToolSnapshot(client, serverId, discovered.status, discovered.failureReason, discovered.tools)
    })
    await ownerIntegrationSettingsChanged(this.pool, userId)
    return {
      serverId,
      scope: 'personal',
      status: discovered.status,
      discoveredAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      failureReason: discovered.failureReason,
      tools: discovered.status === 'connected' ? discovered.tools : [],
    }
  }

  private async discoverWorkspaceTools(
    userId: string,
    serverId: string,
    workspaceId: string,
    timeoutMs: number,
    startedAt: number,
  ): Promise<DiscoverMcpToolsResult> {
    const resolved = await this.resolveWorkspaceServerTarget(userId, workspaceId, serverId)
    if (!resolved.enabled) {
      return { serverId, scope: 'workspace', status: 'disabled', discoveredAt: new Date().toISOString(), durationMs: Date.now() - startedAt, failureReason: null, tools: [] }
    }
    const { rows: existingRows } = await this.pool.query<{ tool_name: string; enabled: boolean }>(
      'SELECT tool_name,enabled FROM workspace_mcp_server_tools WHERE server_id=$1',
      [serverId],
    )
    const existingEnabled = new Map(existingRows.map(row => [row.tool_name, row.enabled]))
    const discovered = await this.paginateDiscovery(async () => resolved.target, timeoutMs, existingEnabled)
    await withPoolTransaction(this.pool, async client => {
      const { rows: [current] } = await client.query<{ revision: number }>(
        'SELECT revision FROM workspace_mcp_servers WHERE id=$1 AND workspace_id=$2 FOR UPDATE',
        [serverId, workspaceId],
      )
      if (!current || current.revision !== resolved.revision) throw new PluginError('mcpConnectionChanged', 409)
      if (!(discovered.status === 'needs_connect' && resolved.connectionMode === 'member')) {
        await client.query(
          'UPDATE workspace_mcp_servers SET connection_status=$2,last_checked_at=now(),check_failure=$3 WHERE id=$1',
          [serverId, discovered.status, discovered.failureReason],
        )
      }
      if (discovered.status !== 'connected') return
      await client.query('UPDATE workspace_mcp_server_tools SET available=false WHERE server_id=$1', [serverId])
      for (const tool of discovered.tools) {
        await client.query(
          `INSERT INTO workspace_mcp_server_tools(server_id,tool_name,description) VALUES($1,$2,$3)
           ON CONFLICT(server_id,tool_name) DO UPDATE SET description=$3,available=true,updated_at=now()`,
          [serverId, tool.name, tool.description],
        )
      }
    })
    await workspaceListChanged(this.pool, workspaceId, ['workspace_settings'])
    return {
      serverId,
      scope: 'workspace',
      status: discovered.status,
      discoveredAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      failureReason: discovered.failureReason,
      tools: discovered.status === 'connected' ? discovered.tools : [],
    }
  }

  async listTools(userId: string, serverId: string, scope: 'personal' | 'workspace', workspaceId?: string) {
    if (scope === 'workspace') {
      if (!workspaceId) throw new PluginError('invalidPluginInput', 400)
      await this.workspaceServers.member(userId, workspaceId)
      const { rowCount } = await this.pool.query(
        'SELECT 1 FROM workspace_mcp_servers WHERE id=$1 AND workspace_id=$2',
        [serverId, workspaceId],
      )
      if (!rowCount) throw new PluginError('mcpNotFound', 404)
      const { rows } = await this.pool.query<{ name: string; enabled: boolean; description: string; available: boolean }>(
        'SELECT tool_name AS name,enabled,description,available FROM workspace_mcp_server_tools WHERE server_id=$1 ORDER BY tool_name',
        [serverId],
      )
      return { serverId, scope, tools: rows }
    }
    const { rowCount } = await this.pool.query(
      'SELECT 1 FROM personal_mcp_servers WHERE id=$1 AND user_id=$2',
      [serverId, userId],
    )
    if (!rowCount) throw new PluginError('mcpNotFound', 404)
    const { rows } = await this.pool.query<{ name: string; enabled: boolean; description: string; available: boolean }>(
      'SELECT tool_name AS name,enabled,description,available FROM mcp_server_tools WHERE server_id=$1 ORDER BY tool_name',
      [serverId],
    )
    return { serverId, scope, tools: rows }
  }

  /** Atomically updates per-tool enabled/disabled toggles for an owner's personal MCP or a workspace MCP. */
  async setTools(userId: string, serverId: string, rawInput: BatchUpdateMcpToolsInput) {
    const input = batchUpdateMcpToolsSchema.parse(rawInput)
    const isWorkspace = input.scope === 'workspace'
    if (isWorkspace) await this.workspaceServers.member(userId, input.workspaceId!)

    const changed = await withPoolTransaction(this.pool, async client => {
      const serverCheck = isWorkspace
        ? await client.query('SELECT 1 FROM workspace_mcp_servers WHERE id=$1 AND workspace_id=$2 FOR SHARE', [serverId, input.workspaceId!])
        : await client.query('SELECT 1 FROM personal_mcp_servers WHERE id=$1 AND user_id=$2 FOR SHARE', [serverId, userId])
      if (!serverCheck.rowCount) throw new PluginError('mcpNotFound', 404)

      let anyChanged = false
      const toolTable = isWorkspace ? 'workspace_mcp_server_tools' : 'mcp_server_tools'
      for (const item of input.tools) {
        const { rows: [row] } = await client.query<{ enabled: boolean }>(
          `SELECT enabled FROM ${toolTable} WHERE server_id=$1 AND tool_name=$2 FOR UPDATE`,
          [serverId, item.name],
        )
        if (!row) throw new PluginError('mcpToolNotFound', 404)
        if (item.expectedEnabled !== undefined && row.enabled !== item.expectedEnabled) {
          throw new PluginError('mcpConnectionChanged', 409)
        }
        if (row.enabled !== item.enabled) {
          await client.query(
            `UPDATE ${toolTable} SET enabled=$3,updated_at=now() WHERE server_id=$1 AND tool_name=$2`,
            [serverId, item.name, item.enabled],
          )
          anyChanged = true
        }
      }
      if (isWorkspace) await this.workspaceServers.member(userId, input.workspaceId!)
      return anyChanged
    })

    if (changed) {
      if (isWorkspace) await workspaceListChanged(this.pool, input.workspaceId!, ['workspace_settings'])
      else await ownerIntegrationSettingsChanged(this.pool, userId)
    }
    return this.listTools(userId, serverId, input.scope, input.workspaceId)
  }

  listBotMcp(userId: string, botId: string): Promise<{
    botId: string
    workspaceId: string
    environmentId: string | null
    servers: BotMcpAttachmentView[]
  }> {
    return this.botMcp.listBotMcp(userId, botId)
  }

  setBotMcpAttachment(userId: string, botId: string, rawInput: AttachBotMcpInput) {
    return this.botMcp.setBotMcpAttachment(userId, botId, rawInput)
  }
}

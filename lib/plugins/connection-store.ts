import type { PoolClient } from 'pg'
import { z } from 'zod'
import { PluginError } from './contracts'
import type { PersonalPluginStore } from './store'
import { WorkspaceMcpStore } from './workspace-mcp'
import { mcpEnvironmentSettings, mcpToolName, type McpConnectionDetails, type McpConnectionStatus, type McpToolView } from './connection-contracts'
import { McpOAuthStore } from './mcp-oauth'
import { mcpFailure, runMcpCommand, type McpDependencies } from './mcp'
import { saveToolSnapshot } from './tool-snapshot'
import { withPoolTransaction } from '../db/pool-transaction'
import { ownerIntegrationSettingsChanged } from '@/lib/live/lists'

const pageSchema = z.object({ tools: z.array(z.object({ name: mcpToolName, description: z.string().max(100_000).optional() })), nextCursor: z.string().max(2048).nullable() })

export class McpConnectionStore {
  constructor(readonly personal: PersonalPluginStore, readonly dependencies: McpDependencies = {},
    readonly oauth = new McpOAuthStore(personal.pool, personal.env)) {}
  private async owned(userId: string, serverId: string) {
    const server = (await this.personal.listMcp(userId)).find(row => row.id === serverId)
    if (!server) throw new PluginError('mcpNotFound', 404)
    return server
  }
  private async members() { return this.personal.membership ?? (await import('@/lib/workspace-db')).workspacePool }

  async detail(userId: string, serverId: string, workspaceId?: string): Promise<McpConnectionDetails> {
    if (workspaceId) await new WorkspaceMcpStore(this.personal.pool, this.personal.membership).workspace(userId, workspaceId)
    return this.readDetail(userId, serverId)
  }

  private async readDetail(userId: string, serverId: string): Promise<McpConnectionDetails> {
    const { rows: [state] } = await this.personal.pool.query<{ enabled: boolean; connection_status: McpConnectionStatus; last_checked_at: Date | null; check_failure: string | null }>(
      'SELECT enabled,connection_status,last_checked_at,check_failure FROM personal_mcp_servers WHERE id=$1 AND user_id=$2', [serverId, userId])
    if (!state) throw new PluginError('mcpNotFound', 404)
    const { rows: tools } = await this.personal.pool.query<McpToolView>(`SELECT tool_name AS name,enabled,description,available FROM mcp_server_tools
      WHERE server_id=$1 ORDER BY tool_name`, [serverId])
    const { rows: environments } = await this.personal.pool.query<{ environment_id: string }>(`SELECT environment_id FROM mcp_server_environments
      WHERE server_id=$1 ORDER BY environment_id`, [serverId])
    const { rows: [deviceCheck] } = await this.personal.pool.query<{ id: string; device_id: string; expires_at: Date }>(`SELECT id,device_id,expires_at FROM mcp_device_checks WHERE server_id=$1 AND completed_at IS NULL ORDER BY created_at DESC LIMIT 1`, [serverId])
    const expired = deviceCheck && deviceCheck.expires_at.getTime() <= Date.now()
    return { id: serverId, status: state.enabled ? expired ? 'check_failed' : state.connection_status : 'disabled', lastCheckedAt: state.last_checked_at?.toISOString() ?? null,
      failureReason: expired ? 'deviceCheckExpired' : state.check_failure, authorizationUrl: await this.oauth.authorizationUrl(userId, serverId),
      tools, environmentIds: environments.map(row => row.environment_id), deviceCheck: deviceCheck ? { id: deviceCheck.id, deviceId: deviceCheck.device_id,
        expiresAt: deviceCheck.expires_at.toISOString(), status: deviceCheck.expires_at.getTime() > Date.now() ? 'pending' : 'expired' } : null }
  }

  async search(userId: string, options: { workspaceId?: string; query?: string; environmentId?: string } = {}) {
    const page = options.workspaceId ? await new WorkspaceMcpStore(this.personal.pool, this.personal.membership).list(userId, options.workspaceId) : null
    const servers = page?.servers ?? await this.personal.listMcp(userId)
    const query = (options.query ?? '').trim().toLowerCase()
    if (query.length > 200) throw new PluginError('invalidPluginInput', 400)
    // One listing for every candidate, instead of a full detail (and its workspace listing)
    // per connection, so a search matching one connection reads one page of rows.
    const ids = servers.map(server => server.id)
    const { rows: bindings } = await this.personal.pool.query<{ server_id: string; workspace_id: string; environment_id: string }>(
      'SELECT server_id,workspace_id,environment_id FROM mcp_server_environments WHERE server_id=ANY($1::uuid[])', [ids])
    const { rows: toolRows } = await this.personal.pool.query<{ server_id: string; name: string }>(
      `SELECT server_id,tool_name AS name FROM mcp_server_tools
      WHERE server_id=ANY($1::uuid[])`, [ids])
    const candidates = servers.filter(server => {
      const scoped = bindings.filter(binding => binding.server_id === server.id)
      // A connection bound only to other workspaces cannot run here.
      if (scoped.length && options.workspaceId && !scoped.some(binding => binding.workspace_id === options.workspaceId)) return false
      const visible = scoped.filter(binding => !options.workspaceId || binding.workspace_id === options.workspaceId)
      if (options.environmentId && visible.length && !visible.some(binding => binding.environment_id === options.environmentId)) return false
      const tools = toolRows.filter(tool => tool.server_id === server.id)
      return !query || [server.name, server.url ?? '', ...tools.map(tool => tool.name)].some(value => value.toLowerCase().includes(query))
    })
    const matched = await Promise.all(candidates.map(async server => ({ ...server, ...await this.readDetail(userId, server.id) })))
    return { ...(page ? { workspaceId: page.workspaceId, workspaceKind: page.workspaceKind } : {}), servers: matched, count: matched.length }
  }

  /** Owner-only changes that invalidate frozen references (the revision bump fails runs admitted
   * against the old scope). A tool switch is not one of them: see `setTool`. */
  private async write<T>(userId: string, serverId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withPoolTransaction(this.personal.pool, async client => {
      if (!(await client.query('SELECT 1 FROM personal_mcp_servers WHERE id=$1 AND user_id=$2 FOR UPDATE', [serverId, userId])).rowCount) throw new PluginError('mcpNotFound', 404)
      const result = await work(client)
      await client.query('UPDATE personal_mcp_servers SET revision=revision+1 WHERE id=$1', [serverId])
      return result
    })
  }

  /**
   * Turn one tool on or off, as Capy's per-tool switches do. Only the connection's owner may:
   * it runs on the owner's credential and is never shared (decision 2026-11-27-1700), so no
   * workspace member or admin can widen (or narrow) what it may do, and one switch applies to
   * every run that uses it.
   * The connection itself does not change, so its revision stays and running tasks keep it:
   * every call re-reads the switch (`createPersonalMcpRuntime`), so a tool turned off is refused
   * from the next call and one turned on works from the next call. `expectedEnabled` is the
   * state the caller last saw; a different stored state is a concurrent change (409).
   */
  async setTool(userId: string, serverId: string, name: string, enabled: boolean, options: { expectedEnabled?: boolean } = {}) {
    const toolName = mcpToolName.parse(name)
    if (typeof enabled !== 'boolean' || options.expectedEnabled !== undefined && typeof options.expectedEnabled !== 'boolean') throw new PluginError('invalidPluginInput', 400)
    const changed = await withPoolTransaction(this.personal.pool, async client => {
      // FOR SHARE: switches on different tools do not wait on each other, but a check or a
      // connection change (both FOR UPDATE) does not interleave with one.
      if (!(await client.query('SELECT 1 FROM personal_mcp_servers WHERE id=$1 AND user_id=$2 FOR SHARE', [serverId, userId])).rowCount) throw new PluginError('mcpNotFound', 404)
      const { rows: [tool] } = await client.query<{ enabled: boolean }>('SELECT enabled FROM mcp_server_tools WHERE server_id=$1 AND tool_name=$2 FOR UPDATE', [serverId, toolName])
      if (!tool) throw new PluginError('mcpToolNotFound', 404)
      if (options.expectedEnabled !== undefined && tool.enabled !== options.expectedEnabled) throw new PluginError('mcpConnectionChanged', 409)
      if (tool.enabled === enabled) return false
      await client.query('UPDATE mcp_server_tools SET enabled=$3,updated_at=now() WHERE server_id=$1 AND tool_name=$2', [serverId, toolName, enabled])
      return true
    })
    if (changed) await ownerIntegrationSettingsChanged(this.personal.pool, userId)
    return this.detail(userId, serverId)
  }

  async setEnvironments(userId: string, serverId: string, raw: z.infer<typeof mcpEnvironmentSettings>) {
    const input = mcpEnvironmentSettings.parse(raw)
    await this.owned(userId, serverId)
    const sharing = new WorkspaceMcpStore(this.personal.pool, this.personal.membership)
    await sharing.workspace(userId, input.workspaceId)
    const members = await this.members()
    const { rows } = await members.query<{ id: string }>(`SELECT id FROM workspace_environments WHERE "workspaceId"=$1 AND id=ANY($2::uuid[]) AND "archivedAt" IS NULL
      AND (scope='workspace' OR "ownerId"=$3)`, [input.workspaceId, input.environmentIds, userId])
    if (rows.length !== input.environmentIds.length) throw new PluginError('environmentAccessDenied', 403)
    await this.write(userId, serverId, async client => {
      await sharing.workspace(userId, input.workspaceId)
      await client.query('DELETE FROM mcp_server_environments WHERE server_id=$1 AND workspace_id=$2', [serverId, input.workspaceId])
      for (const environmentId of input.environmentIds) await client.query(`INSERT INTO mcp_server_environments(server_id,workspace_id,environment_id) VALUES($1,$2,$3)`, [serverId, input.workspaceId, environmentId])
    })
    await ownerIntegrationSettingsChanged(this.personal.pool, userId)
    return this.detail(userId, serverId, input.workspaceId)
  }

  /** Enumerate all pages before changing the catalogue. A partial failed check
   * never removes the last confirmed tool list or resets a user's switches. */
  async check(userId: string, serverId: string, authorize = true): Promise<McpConnectionDetails> {
    const installation = await this.owned(userId, serverId)
    if (!installation.enabled) return this.detail(userId, serverId)
    if (installation.transport === 'stdio') throw new PluginError('mcpCheckRequiresDevice', 409)
    const tools: z.infer<typeof pageSchema>['tools'] = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    let failureReason: string | null = null
    let status: 'connected' | 'needs_connect' | 'check_failed' = 'connected'
    for (let page = 0; page < 20; page++) {
      const result = await runMcpCommand(async () => {
        const connection = await this.personal.mcpConnection(userId, serverId, installation.revision)
        if (connection.transport === 'stdio') throw new PluginError('mcpCheckRequiresDevice', 409)
        return { url: connection.url, transport: connection.transport, headers: connection.headers, secrets: [...Object.values(connection.headers), connection.url] }
      }, cursor ? { cursor } : {}, this.dependencies, {
        code: error => {
          const failure = mcpFailure(error, 'connect')
          status = failure.status === 401 || error instanceof PluginError && error.code === 'mcpNeedsConnect' ? 'needs_connect' : 'check_failed'
          failureReason = error instanceof PluginError ? error.code : [failure.reason, failure.status].filter(Boolean).join(':')
          return 'mcpUnavailable'
        },
      })
      const parsed = pageSchema.safeParse(result)
      if (!parsed.success) { if (status === 'connected') status = 'check_failed'; failureReason ??= 'invalidToolCatalogue'; break }
      tools.push(...parsed.data.tools)
      if (!parsed.data.nextCursor) break
      if (cursors.has(parsed.data.nextCursor) || page === 19) { status = 'check_failed'; failureReason = 'toolCatalogueIncomplete'; break }
      cursors.add(parsed.data.nextCursor); cursor = parsed.data.nextCursor
    }
    await withPoolTransaction(this.personal.pool, async client => {
      const { rows: [current] } = await client.query<{ revision: number }>('SELECT revision FROM personal_mcp_servers WHERE id=$1 AND user_id=$2 FOR UPDATE', [serverId, userId])
      if (!current || current.revision !== installation.revision) throw new PluginError('mcpConnectionChanged', 409)
      await saveToolSnapshot(client, serverId, status, failureReason, tools)
    })
    await ownerIntegrationSettingsChanged(this.personal.pool, userId)
    const checked = await this.detail(userId, serverId)
    if (checked.status !== 'needs_connect' || !authorize) return checked
    const authorized = await this.oauth.start(userId, serverId).catch(error => { if (!(error instanceof PluginError)) throw error })
    if (authorized?.status === 'connected') return this.check(userId, serverId, false)
    return this.detail(userId, serverId)
  }

  /** Fetch one SEP-1865 `ui://` resource from the caller's own Personal MCP server only. */
  async readResource(userId: string, serverId: string, rawUri: string) {
    const { parseUiResourceUri, unwrapMcpAppResource } = await import('./mcp-apps')
    const resourceUri = parseUiResourceUri(rawUri)
    const installation = await this.owned(userId, serverId)
    if (!installation.enabled) throw new PluginError('mcpUnavailable', 403)
    if (installation.transport === 'stdio') throw new PluginError('mcpUnavailable', 400)
    const result = await runMcpCommand(async () => {
      const connection = await this.personal.mcpConnection(userId, serverId, installation.revision)
      if (connection.transport === 'stdio') throw new PluginError('mcpUnavailable', 400)
      return { url: connection.url, transport: connection.transport, headers: connection.headers, secrets: [...Object.values(connection.headers), connection.url] }
    }, { resourceUri }, this.dependencies, {
      ready: async () => { await this.personal.mcpConnection(userId, serverId, installation.revision) },
      code: error => error instanceof PluginError ? error.code : undefined,
    })
    return unwrapMcpAppResource(result as Parameters<typeof unwrapMcpAppResource>[0])
  }
}

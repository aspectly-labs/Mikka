import { eq } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { db } from '@/lib/db'
import { bots } from '@/lib/db/schema'
import { PluginError } from './contracts'
import { attachBotMcpSchema, type AttachBotMcpInput } from './mcp-schema'
import { withPoolTransaction } from '../db/pool-transaction'
import { ownerIntegrationSettingsChanged, workspaceListChanged } from '@/lib/live/lists'

type Query = Pick<Pool | PoolClient, 'query'>

export type BotRecord = {
  id: string
  ownerId: string | null
  workspaceId: string
  environmentId: string | null
}

type WorkspaceRecord = {
  id: string
  kind: 'personal' | 'team'
}

type EnvironmentRecord = {
  id: string
  scope: 'personal' | 'workspace'
  ownerId: string | null
}

export interface BotMcpAttachmentView {
  serverId: string
  name: string
  scope: 'personal' | 'workspace'
  enabled: boolean
  attached: boolean
}

export type BotReader = (botId: string) => Promise<BotRecord | null>

async function readBotRecord(botId: string): Promise<BotRecord | null> {
  const [row] = await db
    .select({
      id: bots.id,
      ownerId: bots.ownerId,
      workspaceId: bots.workspaceId,
      environmentId: bots.environmentId,
    })
    .from(bots)
    .where(eq(bots.id, botId))
    .limit(1)
  return row ?? null
}

/**
 * Per-Bot / per-Factory MCP scoping service.
 * Strictly enforces Decision 2026-11-27-1700: a Personal MCP (`scope='personal'`)
 * can NEVER be attached to another user's Bot or any shared workspace Bot.
 */
export class BotMcpService {
  constructor(
    readonly pool: Pool,
    readonly membership?: Query,
    readonly readBot: BotReader = readBotRecord,
  ) {}

  private async members(): Promise<Query> {
    return this.membership ?? (await import('@/lib/workspace-db')).workspacePool
  }

  private async loadBotContext(userId: string, botId: string): Promise<{
    bot: BotRecord
    workspace: WorkspaceRecord
    environment: EnvironmentRecord | null
  }> {
    const bot = await this.readBot(botId)
    if (!bot) throw new PluginError('botNotFound', 404)
    const members = await this.members()
    const { rows: [workspace] } = await members.query<WorkspaceRecord>(
      `SELECT w.id,w.kind FROM mikka_workspaces w
       JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m."userId"=$2 AND m.status='active'
       WHERE w.id=$1`,
      [bot.workspaceId, userId],
    )
    if (!workspace) throw new PluginError('workspaceAccessDenied', 403)
    const environment = bot.environmentId
      ? (await members.query<EnvironmentRecord>(
          'SELECT id,scope,"ownerId" FROM workspace_environments WHERE id=$1 AND "workspaceId"=$2 AND "archivedAt" IS NULL',
          [bot.environmentId, bot.workspaceId],
        )).rows[0] ?? null
      : null
    return { bot, workspace, environment }
  }

  async listBotMcp(userId: string, botId: string): Promise<{
    botId: string
    workspaceId: string
    environmentId: string | null
    servers: BotMcpAttachmentView[]
  }> {
    const { bot, workspace, environment } = await this.loadBotContext(userId, botId)
    const { rows: workspaceRows } = await this.pool.query<{ id: string; name: string; enabled: boolean; environment_id: string | null }>(
      'SELECT id,name,enabled,environment_id FROM workspace_mcp_servers WHERE workspace_id=$1 ORDER BY created_at,id',
      [bot.workspaceId],
    )
    const servers: BotMcpAttachmentView[] = workspaceRows.map(row => ({
      serverId: row.id,
      name: row.name,
      scope: 'workspace',
      enabled: row.enabled,
      attached: row.environment_id === null || (bot.environmentId !== null && row.environment_id === bot.environmentId),
    }))

    const canUsePersonal = bot.ownerId === userId && workspace.kind === 'personal' && environment?.scope !== 'workspace'
    if (canUsePersonal && bot.environmentId) {
      const { rows: personalRows } = await this.pool.query<{ id: string; name: string; enabled: boolean; attached: boolean }>(
        `SELECT s.id,s.name,s.enabled,
          EXISTS(SELECT 1 FROM mcp_server_environments e WHERE e.server_id=s.id AND e.workspace_id=$2 AND e.environment_id=$3) AS attached
         FROM personal_mcp_servers s WHERE s.user_id=$1 ORDER BY s.created_at,s.id`,
        [userId, bot.workspaceId, bot.environmentId],
      )
      for (const row of personalRows) {
        servers.push({
          serverId: row.id,
          name: row.name,
          scope: 'personal',
          enabled: row.enabled,
          attached: row.attached,
        })
      }
    }
    return { botId: bot.id, workspaceId: bot.workspaceId, environmentId: bot.environmentId, servers }
  }

  async setBotMcpAttachment(userId: string, botId: string, rawInput: AttachBotMcpInput) {
    const input = attachBotMcpSchema.parse(rawInput)
    const { bot, workspace, environment } = await this.loadBotContext(userId, botId)

    if (input.scope === 'personal') {
      const { rowCount: ownedServer } = await this.pool.query(
        'SELECT 1 FROM personal_mcp_servers WHERE id=$1 AND user_id=$2',
        [input.serverId, userId],
      )
      if (!ownedServer) throw new PluginError('mcpNotFound', 404)

      // Decision 2026-11-27-1700: personal MCP servers never share to a workspace or another user.
      if (bot.ownerId !== userId || workspace.kind === 'team' || environment?.scope === 'workspace') {
        throw new PluginError('personalMcpCannotShare', 403)
      }
      if (!bot.environmentId || !environment || environment.ownerId !== userId) {
        throw new PluginError('environmentAccessDenied', 409)
      }
      await withPoolTransaction(this.pool, async client => {
        const locked = await client.query(
          'SELECT 1 FROM personal_mcp_servers WHERE id=$1 AND user_id=$2 FOR UPDATE',
          [input.serverId, userId],
        )
        if (!locked.rowCount) throw new PluginError('mcpNotFound', 404)
        if (input.attached) {
          await client.query(
            `INSERT INTO mcp_server_environments(server_id,workspace_id,environment_id)
             VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
            [input.serverId, bot.workspaceId, bot.environmentId],
          )
        } else {
          await client.query(
            'DELETE FROM mcp_server_environments WHERE server_id=$1 AND workspace_id=$2 AND environment_id=$3',
            [input.serverId, bot.workspaceId, bot.environmentId],
          )
        }
        await client.query('UPDATE personal_mcp_servers SET revision=revision+1 WHERE id=$1', [input.serverId])
      })
      await ownerIntegrationSettingsChanged(this.pool, userId)
      return { botId: bot.id, serverId: input.serverId, scope: 'personal' as const, attached: input.attached }
    }

    if (input.attached && !bot.environmentId) {
      throw new PluginError('environmentAccessDenied', 409)
    }
    await withPoolTransaction(this.pool, async client => {
      const { rows: [server] } = await client.query<{ id: string; environment_id: string | null }>(
        'SELECT id,environment_id FROM workspace_mcp_servers WHERE id=$1 AND workspace_id=$2 FOR UPDATE',
        [input.serverId, bot.workspaceId],
      )
      if (!server) throw new PluginError('mcpNotFound', 404)
      const nextEnvironmentId = input.attached
        ? bot.environmentId
        : server.environment_id === bot.environmentId
          ? null
          : server.environment_id
      await client.query(
        'UPDATE workspace_mcp_servers SET environment_id=$2,revision=revision+1,updated_at=now() WHERE id=$1',
        [input.serverId, nextEnvironmentId],
      )
    })
    await workspaceListChanged(this.pool, bot.workspaceId, ['workspace_settings'])
    return { botId: bot.id, serverId: input.serverId, scope: 'workspace' as const, attached: input.attached }
  }
}

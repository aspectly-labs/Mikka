import 'server-only'
import type { AuthInfo } from '@modelcontextprotocol/server'
import { pool } from '@/lib/db'
import { runMcpAuthority } from '@/lib/execution-identity'
import { verifyRunToken, workerRun } from '@/lib/mcp/worker'
import { PluginError } from './contracts'
import { createPersonalMcpRuntime, type PersonalMcpCommand, type McpDependencies } from './mcp'
import { personalPlugins } from './runtime'

/** Uses the existing app MCP transport; no remote credential reaches a daemon. */
export const CUSTOM_MCP_TOOLKIT = 'custom_mcp'

/** The same token is checked again after remote initialization, before any tool side effect. */
export async function runCustomMcp(request: Request, auth: AuthInfo, command: PersonalMcpCommand, dependencies?: McpDependencies) {
  const scope = workerRun(auth)
  const guard = async () => {
    const verified = await verifyRunToken(request, auth.token)
    if (!verified || verified.extra?.runId !== scope.id || verified.extra.userId !== scope.userId) throw new PluginError('mcpUnavailable', 403)
    const authority = await runMcpAuthority(pool, scope.id, scope.userId)
    if (!authority?.servers.some(server => server.id === command.serverId)) throw new PluginError('mcpNotEnabledForExecution', 403)
  }
  const authority = await runMcpAuthority(pool, scope.id, scope.userId)
  if (!authority) return { error: 'mcpNotEnabledForExecution' }
  return createPersonalMcpRuntime(personalPlugins, dependencies)(scope.userId, {
    servers: authority.servers.map(({ id, name, revision }) => ({ id, name, revision })), skills: [], mcpAuthority: authority,
  }, command, guard)
}

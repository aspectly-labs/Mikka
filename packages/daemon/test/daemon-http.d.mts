import type { ServerLink } from '../src/server-link'
import type { McpDeviceCheckCommand } from '@mikka/protocol/mcp-check'

export function serveDaemonRun(link: ServerLink, deviceId: string, runId: string, credential: string, mcpChecks?: McpDeviceCheckCommand[]): Promise<{
  origin: string
  close(): Promise<void>
}>

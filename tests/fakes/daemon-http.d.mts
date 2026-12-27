import type { ServerLink } from '@mikka/daemon'
import type { McpDeviceCheckCommand } from '@mikka/protocol/mcp-check'

export function serveDaemonRun(link: ServerLink, deviceId: string, runId: string, credential: string, mcpChecks?: McpDeviceCheckCommand[]): Promise<{
  origin: string
  close(): Promise<void>
}>

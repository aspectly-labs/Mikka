import { z } from 'zod'

export const mcpToolName = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/)
/** One tool switch (owner only). `expectedEnabled` is the state the switch showed: a different
 * stored state is a concurrent change (409), never overwritten. */
export const mcpToolSetting = z.object({ enabled: z.boolean(), expectedEnabled: z.boolean().optional() }).strict()
export const mcpOAuthStart = z.object({}).strict()
export type McpConnectionStatus = 'connected' | 'needs_connect' | 'check_failed' | 'disabled'
export type McpToolView = { name: string; enabled: boolean; description: string; available: boolean }
export type McpConnectionDetails = {
  id: string; status: McpConnectionStatus; lastCheckedAt: string | null; failureReason: string | null;
  authorizationUrl: string | null; environmentIds: []; tools: McpToolView[];
  deviceCheck: { id: string; deviceId: string; expiresAt: string; status: 'pending' | 'expired' } | null;
}

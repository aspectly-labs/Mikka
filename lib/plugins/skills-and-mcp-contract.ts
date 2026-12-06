import { z } from 'zod'
import { mcpServerKey, mcpServerKeySchema } from './contracts'
import type { McpConnectionStatus } from './connection-contracts'
import { skillDescription, skillName } from './skill-metadata'

/**
 * Canonical Skills catalog & unified MCP/Plugins connection contract (#4075 Slice 3).
 *
 * Enforces:
 * - ADR 2026-11-27-1700: Personal MCP servers are NOT shareable; a thread's personal
 *   MCP servers belong strictly to `threadStarterId` (never the latest message sender
 *   and never another member's own threads).
 * - ADR 2026-11-27-1705: Workspace MCP servers (`shared` | `member` OAuth modes) and
 *   personal MCP servers unify into one 3-group connection view; on key collision,
 *   the thread starter's personal server wins.
 * - ADR 2026-11-27-1615: Zero second permission approvals — no `approvalPolicy`,
 *   `permissionMode`, or `askBeforeUse` fields exist on connections or skills.
 */

export const SKILL_SCOPES = ['builtin', 'personal', 'workspace', 'environment'] as const
export type SkillScope = (typeof SKILL_SCOPES)[number]

export const CONNECTION_SCOPES = ['personal', 'workspace'] as const
export type ConnectionScope = (typeof CONNECTION_SCOPES)[number]

export const WORKSPACE_CONNECTION_MODES = ['shared', 'member'] as const
export type WorkspaceConnectionMode = (typeof WORKSPACE_CONNECTION_MODES)[number]

export const CONNECTION_KINDS = ['mcp', 'plugin_app'] as const
export type ConnectionKind = (typeof CONNECTION_KINDS)[number]

export const CONNECTION_LIST_GROUPS = ['workspace_shared', 'workspace_member', 'personal'] as const
export type ConnectionListGroup = (typeof CONNECTION_LIST_GROUPS)[number]

export type McpContractErrorCode =
  | 'personal_mcp_not_shareable'
  | 'personal_mcp_grant_forbidden'
  | 'personal_mcp_owner_mismatch'
  | 'second_approval_forbidden'

export class McpContractError extends Error {
  readonly code: McpContractErrorCode
  constructor(code: McpContractErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'McpContractError'
    this.code = code
  }
}

export const canonicalSkillEntrySchema = z.object({
  id: z.string().min(1).max(128),
  slug: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(500),
  scope: z.enum(SKILL_SCOPES),
  enabled: z.boolean(),
  workspaceId: z.uuid().nullable(),
  environmentId: z.uuid().nullable(),
  ownerId: z.string().min(1).nullable(),
}).strict()
export type CanonicalSkillEntry = z.infer<typeof canonicalSkillEntrySchema>

const connectionStatusSchema = z.enum(['connected', 'needs_connect', 'check_failed', 'disabled']) satisfies z.ZodType<McpConnectionStatus>

export const personalConnectionContractSchema = z.object({
  id: z.uuid(),
  kind: z.enum(CONNECTION_KINDS),
  scope: z.literal('personal'),
  name: z.string().trim().min(1).max(80),
  serverKey: mcpServerKeySchema.optional(),
  ownerId: z.string().min(1),
  enabled: z.boolean(),
  status: connectionStatusSchema,
  /** Optional workspace/environment restriction; empty means available in every workspace/environment for its owner. */
  workspaceId: z.uuid().nullable().default(null),
  environmentIds: z.array(z.uuid()).max(100).default([]),
  /** Legacy compatibility fields: MUST stay false/null (ADR 2026-11-27-1700). */
  shared: z.literal(false).default(false),
  grantId: z.null().default(null),
}).strict()
export type PersonalConnectionContract = z.infer<typeof personalConnectionContractSchema>

export const workspaceConnectionContractSchema = z.object({
  id: z.uuid(),
  kind: z.enum(CONNECTION_KINDS),
  scope: z.literal('workspace'),
  mode: z.enum(WORKSPACE_CONNECTION_MODES),
  name: z.string().trim().min(1).max(80),
  serverKey: mcpServerKeySchema.optional(),
  workspaceId: z.uuid(),
  /** Empty means workspace-wide; non-empty restricts the server to those Environments. */
  environmentIds: z.array(z.uuid()).max(100).default([]),
  enabled: z.boolean(),
  status: connectionStatusSchema,
  /** For `mode === 'member'`, user IDs who have connected their own OAuth account on this server. */
  connectedUserIds: z.array(z.string().min(1)).default([]),
}).strict()
export type WorkspaceConnectionContract = z.infer<typeof workspaceConnectionContractSchema>

export const unifiedConnectionContractSchema = z.discriminatedUnion('scope', [
  personalConnectionContractSchema,
  workspaceConnectionContractSchema,
])
export type UnifiedConnectionContract = z.infer<typeof unifiedConnectionContractSchema>

export interface CanonicalConnectionView {
  id: string
  kind: ConnectionKind
  scope: ConnectionScope
  group: ConnectionListGroup
  name: string
  serverKey: string
  enabled: boolean
  status: McpConnectionStatus
  mode: WorkspaceConnectionMode | null
  ownerId: string | null
  workspaceId: string | null
  environmentIds: string[]
  shareable: false
}

const SCOPE_PRECEDENCE: Record<SkillScope, number> = {
  environment: 4,
  personal: 3,
  workspace: 2,
  builtin: 1,
}

/**
 * Normalizes a Markdown Skill entry using the canonical `skillName` / `skillDescription`
 * helpers from `lib/plugins/skill-metadata.ts`.
 */
export function buildCanonicalSkillEntry(input: {
  id: string
  slug: string
  body: string
  fallbackName?: string
  scope: SkillScope
  enabled: boolean
  workspaceId: string | null
  environmentId: string | null
  ownerId: string | null
}): CanonicalSkillEntry {
  const fallback = input.fallbackName ?? input.slug
  return canonicalSkillEntrySchema.parse({
    id: input.id,
    slug: input.slug,
    name: skillName(input.body, fallback).slice(0, 120),
    description: skillDescription(input.body, fallback),
    scope: input.scope,
    enabled: input.enabled,
    workspaceId: input.workspaceId,
    environmentId: input.environmentId,
    ownerId: input.ownerId,
  })
}

/**
 * Resolves the active Skills catalog for a thread context, filtering by workspace,
 * environment, and owner, and deduplicating by `slug` with deterministic precedence:
 * `environment > personal > workspace > builtin`.
 */
export function resolveCanonicalSkillsCatalog(input: {
  entries: readonly CanonicalSkillEntry[]
  ownerId: string
  workspaceId: string | null
  environmentId: string | null
}): CanonicalSkillEntry[] {
  const bySlug = new Map<string, CanonicalSkillEntry>()
  for (const entry of input.entries) {
    if (!entry.enabled) continue
    if (entry.scope === 'personal' && entry.ownerId !== input.ownerId) continue
    if (entry.scope === 'workspace' && entry.workspaceId !== input.workspaceId) continue
    if (
      entry.scope === 'environment' &&
      (entry.workspaceId !== input.workspaceId || !input.environmentId || entry.environmentId !== input.environmentId)
    ) {
      continue
    }
    const existing = bySlug.get(entry.slug)
    if (!existing || SCOPE_PRECEDENCE[entry.scope] > SCOPE_PRECEDENCE[existing.scope]) {
      bySlug.set(entry.slug, entry)
    }
  }
  return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))
}

/**
 * Fail-closed gate enforcing ADR 2026-11-27-1700 (Personal MCP servers are not shareable)
 * and ADR 2026-11-27-1615 (No second permission approvals).
 */
export function assertPersonalMcpNonShareable(
  raw: Record<string, unknown>,
  expectedOwnerId?: string,
): PersonalConnectionContract {
  if ('approvalPolicy' in raw || 'permissionMode' in raw || 'askBeforeUse' in raw) {
    throw new McpContractError('second_approval_forbidden')
  }
  if (raw.shared === true || raw.shareToWorkspace === true) {
    throw new McpContractError('personal_mcp_not_shareable')
  }
  if (raw.grantId !== undefined && raw.grantId !== null) {
    throw new McpContractError('personal_mcp_grant_forbidden')
  }
  const parsed = personalConnectionContractSchema.parse(raw)
  if (expectedOwnerId !== undefined && parsed.ownerId !== expectedOwnerId) {
    throw new McpContractError('personal_mcp_owner_mismatch')
  }
  return parsed
}

/**
 * Projects personal + workspace connections into the single unified 3-group view
 * (`workspace_shared`, `workspace_member`, `personal`) matching ADR 2026-11-27-1705.
 * Personal connections are strictly filtered to `viewerId` and never marked shareable.
 */
export function projectUnifiedConnections(input: {
  viewerId: string
  workspaceId: string
  personalConnections: readonly PersonalConnectionContract[]
  workspaceConnections: readonly WorkspaceConnectionContract[]
}): Record<ConnectionListGroup, CanonicalConnectionView[]> {
  const groups: Record<ConnectionListGroup, CanonicalConnectionView[]> = {
    workspace_shared: [],
    workspace_member: [],
    personal: [],
  }

  for (const conn of input.workspaceConnections) {
    if (conn.workspaceId !== input.workspaceId) continue
    const group: ConnectionListGroup = conn.mode === 'shared' ? 'workspace_shared' : 'workspace_member'
    groups[group].push({
      id: conn.id,
      kind: conn.kind,
      scope: 'workspace',
      group,
      name: conn.name,
      serverKey: conn.serverKey ?? mcpServerKey(conn.name),
      enabled: conn.enabled,
      status: conn.status,
      mode: conn.mode,
      ownerId: null,
      workspaceId: conn.workspaceId,
      environmentIds: [...conn.environmentIds],
      shareable: false,
    })
  }

  for (const conn of input.personalConnections) {
    // Fail closed: never project another member's personal MCP server or legacy shares.
    if (conn.ownerId !== input.viewerId || conn.shared !== false || conn.grantId !== null) continue
    if (conn.workspaceId !== null && conn.workspaceId !== input.workspaceId) continue
    groups.personal.push({
      id: conn.id,
      kind: conn.kind,
      scope: 'personal',
      group: 'personal',
      name: conn.name,
      serverKey: conn.serverKey ?? mcpServerKey(conn.name),
      enabled: conn.enabled,
      status: conn.status,
      mode: null,
      ownerId: conn.ownerId,
      workspaceId: conn.workspaceId,
      environmentIds: [...conn.environmentIds],
      shareable: false,
    })
  }

  for (const key of CONNECTION_LIST_GROUPS) {
    groups[key].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  }
  return groups
}

/**
 * Resolves the exact MCP/Plugin connections authorized for a Thread execution.
 *
 * Security invariants (ADR 2026-11-27-1700 & 2026-11-27-1705):
 * 1. Personal connections belong strictly to `threadStarterId`, NEVER to `messageSenderId`
 *    or any other member. A teammate messaging the starter's thread uses the starter's
 *    personal servers there; in the teammate's own threads, only the teammate's servers apply.
 * 2. Legacy shared personal connections (`shared: true` or `grantId !== null`) are rejected.
 * 3. Workspace `member`-mode OAuth servers require `threadStarterId` to be in `connectedUserIds`.
 * 4. Environment restrictions (`environmentIds.length > 0`) fail closed when `environmentId`
 *    is null or absent from `environmentIds`.
 * 5. On `serverKey` collision between a personal server and a workspace server, the starter's
 *    personal server wins and the colliding workspace server is omitted.
 */
export function resolveThreadMcpConnections(input: {
  threadStarterId: string
  messageSenderId: string
  workspaceId: string
  environmentId: string | null
  personalConnections: readonly PersonalConnectionContract[]
  workspaceConnections: readonly WorkspaceConnectionContract[]
}): CanonicalConnectionView[] {
  const { threadStarterId, workspaceId, environmentId } = input
  const resolved: CanonicalConnectionView[] = []
  const personalKeys = new Set<string>()

  for (const conn of input.personalConnections) {
    if (!conn.enabled || conn.status !== 'connected') continue
    if (conn.ownerId !== threadStarterId) continue
    if (conn.shared !== false || conn.grantId !== null) continue
    if (conn.workspaceId !== null && conn.workspaceId !== workspaceId) continue
    if (conn.environmentIds.length > 0 && (!environmentId || !conn.environmentIds.includes(environmentId))) continue

    const serverKey = conn.serverKey ?? mcpServerKey(conn.name)
    personalKeys.add(serverKey)
    resolved.push({
      id: conn.id,
      kind: conn.kind,
      scope: 'personal',
      group: 'personal',
      name: conn.name,
      serverKey,
      enabled: conn.enabled,
      status: conn.status,
      mode: null,
      ownerId: conn.ownerId,
      workspaceId: conn.workspaceId,
      environmentIds: [...conn.environmentIds],
      shareable: false,
    })
  }

  for (const conn of input.workspaceConnections) {
    if (!conn.enabled || conn.status !== 'connected') continue
    if (conn.workspaceId !== workspaceId) continue
    if (conn.environmentIds.length > 0 && (!environmentId || !conn.environmentIds.includes(environmentId))) continue
    if (conn.mode === 'member' && !conn.connectedUserIds.includes(threadStarterId)) continue

    const serverKey = conn.serverKey ?? mcpServerKey(conn.name)
    // Personal server wins on serverKey collision (ADR 2026-11-27-1705).
    if (personalKeys.has(serverKey)) continue

    resolved.push({
      id: conn.id,
      kind: conn.kind,
      scope: 'workspace',
      group: conn.mode === 'shared' ? 'workspace_shared' : 'workspace_member',
      name: conn.name,
      serverKey,
      enabled: conn.enabled,
      status: conn.status,
      mode: conn.mode,
      ownerId: null,
      workspaceId: conn.workspaceId,
      environmentIds: [...conn.environmentIds],
      shareable: false,
    })
  }

  return resolved
}

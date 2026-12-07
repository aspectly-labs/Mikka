import { ActionFailureError } from '@/lib/action-error'
import type { BotDefaultAgent, BotRunsOn } from '@/lib/bot-settings'
import type { WorkspaceBotModel } from '@/lib/db/schema'
import type { ModelRoutingEffort } from '@/lib/model-routing'
import type { TaskDestination } from '@/lib/task-destination'

/**
 * Legacy role-mutation keys rejected at Bot write boundaries.
 * Bots follow Captain-only semantics (ADR 2026-12-06-1325): no Promote/Demote
 * lifecycle and no secondary Bot role tiers.
 */
const FORBIDDEN_BOT_ROLE_KEYS = new Set([
  'promote',
  'demote',
  'promoted',
  'demoted',
  'role',
  'botRole',
  'captainRole',
  'isCaptain',
])

interface RawOwnerBotRow {
  id: string
  name: string
  color: string
  shape: string
  coordinator?: boolean | null
  environmentId?: string | null
  visibility?: string | null
}

interface RawOwnedBotSettingsRow {
  alias: string | null
  environmentId: string | null
  crewTarget: TaskDestination | null
  defaultAgent: BotDefaultAgent | null
  defaultProfileId: string | null
  runsOn: BotRunsOn | null
  instructions?: string
  effort: ModelRoutingEffort | null
  coordinator?: boolean | null
}

interface BotDispatchEnvironmentInput {
  coordinator?: boolean | null
  environmentId: string | null
  repository: string | null
}

interface RawWorkspaceBotRow {
  id: string
  name: string
  color: string
  shape: string
  ownerId: string | null
  ownerName: string | null
  model: WorkspaceBotModel | null
  coordinator?: boolean | null
  environmentId?: string | null
  environmentRepository?: string | null
  hasLiveEnvironment?: boolean
  legacyRepository: string | null
  runningThreads: number
}

/**
 * Fail-closed guard for Captain-only Bot payloads: refuses any legacy
 * Promote/Demote or role-tier key before schema parsing.
 */
export function assertCaptainOnlyBotInput(input: unknown): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_BOT_ROLE_KEYS.has(key)) {
      throw new ActionFailureError('validationGeneric', undefined, undefined, {
        cause: { code: 'bot_captain_only_field_forbidden', field: key },
      })
    }
  }
}

/**
 * Read-only projection for a person's own Bot list (`listOwnerBots` / `listBots` / `pollBots`).
 * Enforces ADR 2026-12-06-1325:
 * - Coordinator always projects `coordinator: true`, `environmentId: null`, and `visibility: 'private'`.
 * - Standard Bots project their 1:1 `environmentId` and Captain-only fields with no role keys.
 */
export function projectOwnerBotRow(row: RawOwnerBotRow): {
  id: string
  name: string
  color: string
  shape: string
  coordinator: boolean
  environmentId: string | null
  visibility: 'shared' | 'private'
} {
  const coordinator = Boolean(row.coordinator)
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    shape: row.shape,
    coordinator,
    environmentId: coordinator ? null : row.environmentId ?? null,
    visibility: coordinator ? 'private' : row.visibility === 'shared' ? 'shared' : 'private',
  }
}

/**
 * Read-only projection for `readOwnedBotSettings` (`getBotSettings` / `GET|PATCH /api/bots/[botId]`).
 * Guarantees Coordinator always projects `environmentId: null` even on legacy rows, and emits
 * strictly the Captain-only settings shape.
 */
export function projectOwnedBotSettings(row: RawOwnedBotSettingsRow): {
  alias: string | null
  environmentId: string | null
  crewTarget: TaskDestination | null
  defaultAgent: BotDefaultAgent | null
  defaultProfileId: string | null
  runsOn: BotRunsOn | null
  instructions?: string
  effort: ModelRoutingEffort | null
} {
  const coordinator = Boolean(row.coordinator)
  const projected: {
    alias: string | null
    environmentId: string | null
    crewTarget: TaskDestination | null
    defaultAgent: BotDefaultAgent | null
    defaultProfileId: string | null
    runsOn: BotRunsOn | null
    instructions?: string
    effort: ModelRoutingEffort | null
  } = {
    alias: row.alias ?? null,
    environmentId: coordinator ? null : row.environmentId ?? null,
    crewTarget: row.crewTarget ?? null,
    defaultAgent: row.defaultAgent ?? null,
    defaultProfileId: row.defaultProfileId ?? null,
    runsOn: row.runsOn ?? null,
    effort: row.effort ?? null,
  }
  if (row.instructions !== undefined) projected.instructions = row.instructions
  return projected
}

/**
 * Normalizes a Bot's Environment & legacy repository reference for read/dispatch resolution.
 * Coordinator is workspace-level (`environmentId = null`) and never resolves a single bound Environment.
 */
export function projectBotDispatchEnvironment(input: BotDispatchEnvironmentInput): {
  environmentId: string | null
  repository: string | null
} {
  if (input.coordinator) return { environmentId: null, repository: null }
  return {
    environmentId: input.environmentId ?? null,
    repository: input.repository ?? null,
  }
}

/**
 * Read-only projection for the workspace Bot directory (`workspaceBots` / `listWorkspaceBots`).
 * Coordinator never inherits a bound Environment or retired repository; standard Bots resolve
 * their live Environment's first repository with legacy fallback only when unbound/archived.
 */
export function projectWorkspaceBotRow(row: RawWorkspaceBotRow): {
  id: string
  name: string
  color: string
  shape: string
  ownerId: string | null
  ownerName: string | null
  model: WorkspaceBotModel | null
  repository: string | null
  status: 'idle' | 'running'
  runningThreads: number
} {
  const coordinator = Boolean(row.coordinator)
  const runningThreads = Number.isFinite(row.runningThreads) && row.runningThreads > 0 ? Math.trunc(row.runningThreads) : 0
  const repository = coordinator
    ? null
    : row.environmentId && row.hasLiveEnvironment
      ? row.environmentRepository ?? null
      : row.legacyRepository ?? null
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    shape: row.shape,
    ownerId: row.ownerId,
    ownerName: row.ownerId === null ? null : row.ownerName ?? null,
    model: row.model,
    repository,
    status: runningThreads > 0 ? 'running' : 'idle',
    runningThreads,
  }
}

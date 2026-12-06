import { z } from 'zod'
import {
  agentProfilePresetSchema,
  type AgentProfilePreset,
} from '@/lib/factory/agent-profile-definition'
import {
  agentProfileReferenceSchema,
  BUILTIN_AGENT_PROFILE_ID,
} from '@/lib/factory/agent-profile-reference'

/**
 * Pure domain contract for binding a Bot to a canonical, routing-free
 * `AgentProfilePreset` (Mikka #4072 / #4075 / ADR 2026-12-06-1325).
 *
 * Invariants:
 * 1. An `AgentProfilePreset` is strictly content-only (name, description,
 *    roles, enabled, instructions, skills). It never carries model/harness/
 *    effort/machine routing, approval policies, legacy `projectId`, or
 *    `environmentId` overrides.
 * 2. Binding, updating, or detaching a Profile on a Bot NEVER mutates or
 *    overrides the Bot's `environmentId` (rigid 1:1 Environment binding for
 *    standard Bots; `environmentId === null` for the Coordinator Bot).
 * 3. Cross-workspace, archived, or disabled Profile bindings fail closed.
 */

export const FORBIDDEN_PROFILE_ROUTING_KEYS = [
  'environmentId',
  'environment_id',
  'projectId',
  'project_id',
  'harness',
  'model',
  'effort',
  'modelDispatch',
  'machine',
  'machineId',
  'pinnedDeviceId',
  'approvalPolicy',
  'permissionMode',
  'runId',
  'rootRunId',
] as const

export type ForbiddenProfileRoutingKey = (typeof FORBIDDEN_PROFILE_ROUTING_KEYS)[number]

const FORBIDDEN_ROUTING_KEY_SET: ReadonlySet<string> = new Set(FORBIDDEN_PROFILE_ROUTING_KEYS)

export const botKindSchema = z.enum(['standard', 'coordinator'])
export type BotKind = z.infer<typeof botKindSchema>

export const botProfileSubjectSchema = z.strictObject({
  botId: z.string().trim().min(1).max(128),
  workspaceId: z.string().trim().min(1).max(128),
  kind: botKindSchema,
  environmentId: z.string().trim().min(1).max(128).nullable(),
  baseInstructions: z.string().max(24_000).default(''),
  archivedAt: z.string().trim().min(1).nullable().optional(),
})
export type BotProfileSubject = z.infer<typeof botProfileSubjectSchema>

export interface BotProfileCandidateRecord {
  readonly profileId: string
  /** Required for custom (UUID) presets; omitted or null for built-in `'default'`. */
  readonly workspaceId?: string | null
  readonly version: number
  readonly digest: string
  readonly archivedAt?: string | null
  readonly preset: unknown
}

export type BotProfileBindingErrorCode =
  | 'INVALID_BOT_SUBJECT'
  | 'BOT_ENVIRONMENT_INVARIANT_VIOLATION'
  | 'BOT_ARCHIVED'
  | 'INVALID_PROFILE_REFERENCE'
  | 'PROFILE_CROSS_WORKSPACE'
  | 'PROFILE_ARCHIVED'
  | 'PROFILE_DISABLED'
  | 'PROFILE_FORBIDDEN_ROUTING_FIELDS'
  | 'INVALID_PROFILE_PRESET'
  | 'INVALID_PROFILE_METADATA'

export interface BotProfileBindingSuccess {
  readonly ok: true
  readonly botId: string
  readonly workspaceId: string
  readonly botKind: BotKind
  /** Preserved verbatim from the Bot; a Profile can never override this. */
  readonly environmentId: string | null
  readonly environmentOverridden: false
  readonly routingFieldsPresent: false
  readonly profileId: string
  readonly profileVersion: number
  readonly profileDigest: string
  readonly preset: AgentProfilePreset
  readonly effectiveInstructions: string
  readonly effectiveSkills: readonly string[]
}

export interface BotProfileBindingFailure {
  readonly ok: false
  readonly code: BotProfileBindingErrorCode
  readonly message: string
  readonly forbiddenKeys?: readonly string[]
}

export type BotProfileBindingResult = BotProfileBindingSuccess | BotProfileBindingFailure

export interface BotProfileDetachResult {
  readonly ok: true
  readonly botId: string
  readonly workspaceId: string
  readonly botKind: BotKind
  readonly environmentId: string | null
  readonly environmentOverridden: false
  readonly profileId: null
  readonly effectiveInstructions: string
  readonly effectiveSkills: readonly string[]
}

/**
 * Inspects an unknown preset payload and returns any forbidden routing,
 * Environment-override, legacy-Project, or approval-policy keys present at the
 * top level or nested one level deep.
 */
export function findForbiddenProfileRoutingKeys(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return []
  const found = new Set<string>()
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (FORBIDDEN_ROUTING_KEY_SET.has(key)) {
      found.add(key)
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const nestedKey of Object.keys(value as Record<string, unknown>)) {
        if (FORBIDDEN_ROUTING_KEY_SET.has(nestedKey)) {
          found.add(`${key}.${nestedKey}`)
        }
      }
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b, 'en'))
}

function validateBotSubject(
  rawBot: unknown,
): { ok: true; bot: BotProfileSubject } | BotProfileBindingFailure {
  const parsed = botProfileSubjectSchema.safeParse(rawBot)
  if (!parsed.success) {
    return {
      ok: false,
      code: 'INVALID_BOT_SUBJECT',
      message: 'Bot subject is missing required identifiers or has unexpected fields.',
    }
  }
  const bot = parsed.data
  if (bot.archivedAt) {
    return {
      ok: false,
      code: 'BOT_ARCHIVED',
      message: 'Cannot modify Profile binding on an archived Bot.',
    }
  }
  if (bot.kind === 'standard' && bot.environmentId === null) {
    return {
      ok: false,
      code: 'BOT_ENVIRONMENT_INVARIANT_VIOLATION',
      message: 'Standard Bot must be rigidly bound to a non-null Environment.',
    }
  }
  if (bot.kind === 'coordinator' && bot.environmentId !== null) {
    return {
      ok: false,
      code: 'BOT_ENVIRONMENT_INVARIANT_VIOLATION',
      message: 'Coordinator Bot must have environmentId = null.',
    }
  }
  return { ok: true, bot }
}

/**
 * Validates and resolves a Bot's binding to a canonical routing-free
 * `AgentProfilePreset`, guaranteeing that `bot.environmentId` is never
 * overridden and no routing/approval/legacy-project keys leak through.
 */
export function bindBotToAgentProfilePreset(
  rawBot: unknown,
  candidate: BotProfileCandidateRecord,
): BotProfileBindingResult {
  const botCheck = validateBotSubject(rawBot)
  if (!botCheck.ok) return botCheck
  const { bot } = botCheck

  const refCheck = agentProfileReferenceSchema.safeParse(candidate.profileId)
  if (!refCheck.success) {
    return {
      ok: false,
      code: 'INVALID_PROFILE_REFERENCE',
      message: 'Profile reference must be "default" or a valid UUID.',
    }
  }

  if (
    !Number.isInteger(candidate.version) ||
    candidate.version < 1 ||
    typeof candidate.digest !== 'string' ||
    candidate.digest.trim().length === 0
  ) {
    return {
      ok: false,
      code: 'INVALID_PROFILE_METADATA',
      message: 'Profile version must be a positive integer and digest must be non-empty.',
    }
  }

  const isBuiltin = refCheck.data === BUILTIN_AGENT_PROFILE_ID
  if (!isBuiltin) {
    if (!candidate.workspaceId || candidate.workspaceId.trim() !== bot.workspaceId) {
      return {
        ok: false,
        code: 'PROFILE_CROSS_WORKSPACE',
        message: 'Custom Agent Profile preset must belong to the same workspace as the Bot.',
      }
    }
  }

  if (candidate.archivedAt) {
    return {
      ok: false,
      code: 'PROFILE_ARCHIVED',
      message: 'Cannot bind a Bot to an archived Agent Profile preset.',
    }
  }

  const forbiddenKeys = findForbiddenProfileRoutingKeys(candidate.preset)
  if (forbiddenKeys.length > 0) {
    return {
      ok: false,
      code: 'PROFILE_FORBIDDEN_ROUTING_FIELDS',
      message: `Agent Profile preset contains forbidden routing or override fields: ${forbiddenKeys.join(', ')}.`,
      forbiddenKeys,
    }
  }

  const presetCheck = agentProfilePresetSchema.safeParse(candidate.preset)
  if (!presetCheck.success) {
    return {
      ok: false,
      code: 'INVALID_PROFILE_PRESET',
      message: 'Agent Profile payload does not conform to canonical routing-free AgentProfilePreset.',
    }
  }

  const preset = presetCheck.data
  if (!preset.enabled) {
    return {
      ok: false,
      code: 'PROFILE_DISABLED',
      message: 'Cannot bind a Bot to a disabled Agent Profile preset.',
    }
  }

  const effectiveInstructions = [bot.baseInstructions.trim(), preset.instructions.trim()]
    .filter((segment) => segment.length > 0)
    .join('\n\n')
  const effectiveSkills = [...new Set(preset.skills)].sort((a, b) => a.localeCompare(b, 'en'))

  return {
    ok: true,
    botId: bot.botId,
    workspaceId: bot.workspaceId,
    botKind: bot.kind,
    environmentId: bot.environmentId,
    environmentOverridden: false,
    routingFieldsPresent: false,
    profileId: refCheck.data,
    profileVersion: candidate.version,
    profileDigest: candidate.digest.trim(),
    preset,
    effectiveInstructions,
    effectiveSkills,
  }
}

/**
 * Detaches any bound Agent Profile preset from a Bot while preserving its
 * Environment binding and base instructions verbatim.
 */
export function detachBotAgentProfilePreset(
  rawBot: unknown,
): BotProfileDetachResult | BotProfileBindingFailure {
  const botCheck = validateBotSubject(rawBot)
  if (!botCheck.ok) return botCheck
  const { bot } = botCheck

  return {
    ok: true,
    botId: bot.botId,
    workspaceId: bot.workspaceId,
    botKind: bot.kind,
    environmentId: bot.environmentId,
    environmentOverridden: false,
    profileId: null,
    effectiveInstructions: bot.baseInstructions.trim(),
    effectiveSkills: [],
  }
}

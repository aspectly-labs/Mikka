import { z } from 'zod'

/**
 * Canonical multi-Bot & Coordinator `@mention` routing contract (Mikka #4075).
 *
 * Thread-first by design:
 * - Does not require a `Task` (`issueId`) and never exposes internal execution `Run`s.
 * - Standard Bots bind rigidly to one immutable `environmentId` (`environmentId !== null`)
 *   and may only be directly routed within the same Environment.
 * - The Coordinator always has `environmentId === null` and handles explicit
 *   `@coordinator` mentions as well as standalone / cross-environment triage.
 */
export const BOT_MENTION_CHIP_PREFIX = 'bot:'
export const COORDINATOR_MENTION_HANDLE = 'coordinator'

export const MENTION_ROUTE_MODES = [
  'bot_direct',
  'coordinator_triage',
] as const

export type MentionRouteMode = (typeof MENTION_ROUTE_MODES)[number]

export const MENTION_REJECTION_REASONS = [
  'cross_environment_forbidden',
  'bot_unavailable',
  'bot_not_accessible',
  'invalid_bot_binding',
  'invalid_coordinator_binding',
  'unknown_mention_target',
] as const

export type MentionRejectionReason = (typeof MENTION_REJECTION_REASONS)[number]

const nonEmptyIdSchema = z.string().trim().min(1).max(200)

export const routableAgentSchema = z.object({
  id: nonEmptyIdSchema,
  name: z.string().trim().min(1).max(120),
  kind: z.enum(['bot', 'coordinator']),
  workspaceId: nonEmptyIdSchema,
  ownerId: nonEmptyIdSchema,
  environmentId: nonEmptyIdSchema.nullable(),
  active: z.boolean().default(true),
  sharedInWorkspace: z.boolean().default(true),
}).strict()

export type RoutableAgent = z.input<typeof routableAgentSchema>
export type NormalizedRoutableAgent = z.infer<typeof routableAgentSchema>

export const structuredMentionChipSchema = z.object({
  /** Accepts either raw agent ID or `bot:<id>` chip format. */
  id: nonEmptyIdSchema,
  label: z.string().trim().min(1).max(120).optional(),
}).strict()

export type StructuredMentionChip = z.infer<typeof structuredMentionChipSchema>

export const mentionRoutingInputSchema = z.object({
  workspaceId: nonEmptyIdSchema,
  senderUserId: nonEmptyIdSchema,
  threadId: nonEmptyIdSchema.nullable().optional(),
  threadEnvironmentId: nonEmptyIdSchema.nullable().optional(),
  assignedBotId: nonEmptyIdSchema.nullable().optional(),
  messageText: z.string().max(50_000).default(''),
  mentionChips: z.array(structuredMentionChipSchema).optional(),
  candidates: z.array(routableAgentSchema),
  /** When true, falls back to Coordinator triage if all explicit mentions were rejected. */
  fallbackToCoordinatorOnBlockedMention: z.boolean().default(false),
}).strict()

export type MentionRoutingInput = z.input<typeof mentionRoutingInputSchema>

export interface MentionRouteTarget {
  readonly agentId: string
  readonly agentName: string
  readonly mode: MentionRouteMode
  readonly environmentId: string | null
  readonly via: 'chip' | 'text' | 'assigned_bot' | 'default_triage'
}

export interface RejectedMention {
  readonly targetRef: string
  readonly agentId: string | null
  readonly reason: MentionRejectionReason
}

export type MentionRoutingResult =
  | {
      readonly ok: true
      readonly targets: readonly MentionRouteTarget[]
      readonly rejected: readonly RejectedMention[]
      readonly requiresTask: false
    }
  | {
      readonly ok: false
      readonly code: 'invalid_input' | 'coordinator_unavailable' | 'invalid_coordinator_binding'
      readonly reason: string
      readonly targets: readonly []
      readonly rejected: readonly RejectedMention[]
    }

/** Strip optional `bot:` mention chip prefix to recover the raw agent ID. */
export function parseMentionChipAgentId(rawId: string): string {
  const trimmed = rawId.trim()
  return trimmed.startsWith(BOT_MENTION_CHIP_PREFIX)
    ? trimmed.slice(BOT_MENTION_CHIP_PREFIX.length).trim()
    : trimmed
}

/**
 * Check whether plain message text `@`-mentions a name (`@Name` followed by
 * end-of-string, whitespace, or punctuation — never matching a prefix of another word).
 */
export function textMentionsHandle(body: string, handle: string): boolean {
  const cleanHandle = handle.trim().toLowerCase()
  if (!cleanHandle) return false
  const needle = `@${cleanHandle}`
  const text = body.toLowerCase()
  for (let index = text.indexOf(needle); index >= 0; index = text.indexOf(needle, index + 1)) {
    const prev = index > 0 ? text.charAt(index - 1) : ''
    if (prev && /[\p{L}\p{N}_-]/u.test(prev)) continue
    const next = text.charAt(index + needle.length)
    if (!next || !/[\p{L}\p{N}_-]/u.test(next)) return true
  }
  return false
}

function validateAgentBinding(agent: NormalizedRoutableAgent): MentionRejectionReason | null {
  if (agent.kind === 'coordinator' && agent.environmentId !== null) {
    return 'invalid_coordinator_binding'
  }
  if (agent.kind === 'bot' && agent.environmentId === null) {
    return 'invalid_bot_binding'
  }
  return null
}

function isAccessibleToSender(
  agent: NormalizedRoutableAgent,
  workspaceId: string,
  senderUserId: string,
): boolean {
  if (agent.workspaceId !== workspaceId) return false
  if (agent.ownerId === senderUserId) return true
  return agent.sharedInWorkspace
}

/**
 * Resolve multi-Bot and Coordinator `@mention` routing for a Thread message.
 *
 * Rules:
 * 1. Explicit mention chips (`bot:<id>`) and `@Name` text mentions are deduplicated per agent.
 * 2. Standard Bots require `environmentId !== null` and must match `threadEnvironmentId`
 *    when the Thread is bound to an Environment (cross-Environment mentions are rejected).
 * 3. Coordinator must have `environmentId === null`; explicit `@coordinator` routes to
 *    `coordinator_triage`.
 * 4. When no explicit mentions are present: routes to `assignedBotId` (if valid and same
 *    Environment) or defaults to Coordinator triage.
 */
export function resolveMentionRouting(raw: unknown): MentionRoutingResult {
  const parsed = mentionRoutingInputSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      ok: false,
      code: 'invalid_input',
      reason: 'Mention routing input failed schema validation.',
      targets: [],
      rejected: [],
    }
  }

  const input = parsed.data
  const byId = new Map<string, NormalizedRoutableAgent>()
  let coordinator: NormalizedRoutableAgent | null = null

  for (const candidate of input.candidates) {
    byId.set(candidate.id, candidate)
    if (candidate.kind === 'coordinator' && candidate.workspaceId === input.workspaceId) {
      coordinator = candidate
    }
  }

  if (coordinator && coordinator.environmentId !== null) {
    return {
      ok: false,
      code: 'invalid_coordinator_binding',
      reason: 'Coordinator must have environmentId === null.',
      targets: [],
      rejected: [],
    }
  }

  const targetsByAgentId = new Map<string, MentionRouteTarget>()
  const rejected: RejectedMention[] = []
  let hadExplicitMention = false

  const tryRouteAgent = (
    agent: NormalizedRoutableAgent,
    targetRef: string,
    via: MentionRouteTarget['via'],
  ) => {
    if (targetsByAgentId.has(agent.id)) return

    const bindingError = validateAgentBinding(agent)
    if (bindingError) {
      rejected.push({ targetRef, agentId: agent.id, reason: bindingError })
      return
    }

    if (!agent.active) {
      rejected.push({ targetRef, agentId: agent.id, reason: 'bot_unavailable' })
      return
    }

    if (!isAccessibleToSender(agent, input.workspaceId, input.senderUserId)) {
      rejected.push({ targetRef, agentId: agent.id, reason: 'bot_not_accessible' })
      return
    }

    if (agent.kind === 'coordinator') {
      targetsByAgentId.set(agent.id, {
        agentId: agent.id,
        agentName: agent.name,
        mode: 'coordinator_triage',
        environmentId: null,
        via,
      })
      return
    }

    if (input.threadEnvironmentId && agent.environmentId !== input.threadEnvironmentId) {
      rejected.push({ targetRef, agentId: agent.id, reason: 'cross_environment_forbidden' })
      return
    }

    targetsByAgentId.set(agent.id, {
      agentId: agent.id,
      agentName: agent.name,
      mode: 'bot_direct',
      environmentId: agent.environmentId,
      via,
    })
  }

  for (const chip of input.mentionChips ?? []) {
    hadExplicitMention = true
    const agentId = parseMentionChipAgentId(chip.id)
    const agent = byId.get(agentId)
    if (!agent) {
      rejected.push({ targetRef: chip.id, agentId: null, reason: 'unknown_mention_target' })
      continue
    }
    tryRouteAgent(agent, chip.id, 'chip')
  }

  if (input.messageText) {
    if (coordinator && textMentionsHandle(input.messageText, COORDINATOR_MENTION_HANDLE)) {
      hadExplicitMention = true
      tryRouteAgent(coordinator, `@${COORDINATOR_MENTION_HANDLE}`, 'text')
    }
    for (const candidate of input.candidates) {
      if (textMentionsHandle(input.messageText, candidate.name)) {
        hadExplicitMention = true
        tryRouteAgent(candidate, `@${candidate.name}`, 'text')
      }
    }
  }

  if (!hadExplicitMention) {
    if (input.assignedBotId) {
      const assigned = byId.get(input.assignedBotId)
      if (assigned) {
        tryRouteAgent(assigned, input.assignedBotId, 'assigned_bot')
      } else {
        rejected.push({ targetRef: input.assignedBotId, agentId: null, reason: 'unknown_mention_target' })
      }
    }
    if (targetsByAgentId.size === 0) {
      if (!coordinator || !coordinator.active) {
        return {
          ok: false,
          code: 'coordinator_unavailable',
          reason: 'No active Coordinator is available for default triage.',
          targets: [],
          rejected,
        }
      }
      targetsByAgentId.set(coordinator.id, {
        agentId: coordinator.id,
        agentName: coordinator.name,
        mode: 'coordinator_triage',
        environmentId: null,
        via: 'default_triage',
      })
    }
  } else if (targetsByAgentId.size === 0 && input.fallbackToCoordinatorOnBlockedMention) {
    if (coordinator && coordinator.active) {
      targetsByAgentId.set(coordinator.id, {
        agentId: coordinator.id,
        agentName: coordinator.name,
        mode: 'coordinator_triage',
        environmentId: null,
        via: 'default_triage',
      })
    }
  }

  return {
    ok: true,
    targets: [...targetsByAgentId.values()],
    rejected,
    requiresTask: false,
  }
}

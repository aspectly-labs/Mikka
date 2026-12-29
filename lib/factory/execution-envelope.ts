import { z } from 'zod'
import {
  FACTORY_EXECUTION_ENTRYPOINTS,
  FACTORY_OUTCOMES,
  FACTORY_STAGES,
  FactoryError,
  factoryOutcomeAllowsGitHubWrite,
  resolveFactoryOutcome,
  type FactoryOutcome,
  type FactoryOutcomeResolutionInput,
  type FactoryStage,
  type FactoryStatus,
} from './contract'
import { evaluateBlueprintNextStage, resolveBlueprintInitialStage } from './blueprint-engine'
import { CORE_FACTORY_BLUEPRINT } from './blueprint-spec'
import { publicFactoryState } from './public-flow'
import { userWorkStatusSchema } from '@/lib/user-work-status'

const FACTORY_EXECUTION_ENVELOPE_VERSION = 1 as const
const ANSWER_PERMITTED_STAGES = new Set<FactoryStage>(['clarify', 'execute'])

/**
 * Unified Warp Factory execution envelope attached across all execution entrypoints
 * (Side Thread / Local Fork, Group Chat, Automation, Web Subagent, Direct Thread).
 */
export const factoryExecutionEnvelopeSchema = z.strictObject({
  version: z.literal(FACTORY_EXECUTION_ENVELOPE_VERSION),
  entrypoint: z.enum(FACTORY_EXECUTION_ENTRYPOINTS),
  outcome: z.enum(FACTORY_OUTCOMES),
  initialStage: z.enum(FACTORY_STAGES),
  nextStageAfterExecute: z.enum(FACTORY_STAGES).nullable(),
  skipsReviewAndApproval: z.boolean(),
  githubWriteAllowed: z.boolean(),
  readOnly: z.boolean(),
  workStatus: userWorkStatusSchema,
})

export type FactoryExecutionEnvelope = z.infer<typeof factoryExecutionEnvelopeSchema>

type BuildFactoryExecutionEnvelopeInput = FactoryOutcomeResolutionInput & {
  /** Host-provided scope. An issue worker can also use the thread adapter. */
  issueId?: string | null
  needsSpec?: boolean
  stage?: FactoryStage
  taskStatus?: FactoryStatus
}

/**
 * Resolves the authoritative Warp Factory execution envelope for any entrypoint,
 * enforcing stage skipping (`outcome === 'answer'` skips spec/review/approval and
 * terminates after `execute`), fail-closed GitHub write sealing, and canonical
 * 6-state `UserWorkStatus` projection via `factoryWorkStatus`.
 */
export function buildFactoryExecutionEnvelope(
  input: BuildFactoryExecutionEnvelopeInput,
): FactoryExecutionEnvelope {
  const outcome = resolveFactoryOutcome(input)
  const initialStage = resolveBlueprintInitialStage(CORE_FACTORY_BLUEPRINT, {
    missingInformation: [],
    missingPermissions: [],
    needsSpec: Boolean(input.needsSpec),
    outcome,
  })
  const stage = input.stage ?? initialStage
  if (outcome === 'answer' && !ANSWER_PERMITTED_STAGES.has(stage)) {
    throw new FactoryError('factoryTransition')
  }
  const status = input.taskStatus ?? 'pending'
  const directDelivery = input.issueId === null && input.entrypoint === 'thread' && outcome === 'deliverable'
  const nextStageAfterExecute = evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
    currentInternalStage: 'execute',
    outcome,
    directDelivery,
  }).nextInternalStage ?? null
  const githubWriteAllowed = factoryOutcomeAllowsGitHubWrite(outcome)
  const explicitReadOnly = 'readOnly' in input && input.readOnly === true
  const readOnly = explicitReadOnly || (!githubWriteAllowed && outcome === 'answer')
  const { workStatus } = publicFactoryState({
    stage, status, issueId: input.issueId,
    route: { outcome, factoryExecution: { entrypoint: input.entrypoint } },
  })

  return factoryExecutionEnvelopeSchema.parse({
    version: FACTORY_EXECUTION_ENVELOPE_VERSION,
    entrypoint: input.entrypoint,
    outcome,
    initialStage,
    nextStageAfterExecute,
    skipsReviewAndApproval: nextStageAfterExecute === null,
    githubWriteAllowed,
    readOnly,
    workStatus,
  })
}

type EnforcedSourceFactoryExecution = {
  outcome: FactoryOutcome
  readOnly: boolean
  githubWriteAllowed: boolean
  envelope: FactoryExecutionEnvelope
}

/**
 * Enforces an incoming `coordinator_events.payload.factoryExecution` envelope (or
 * legacy `schedule.codeReview: true` marker) during `store.route()`.
 *
 * - Inherits `envelope.outcome` when `requestedOutcome` is omitted.
 * - Rejects (`FactoryError('factoryTransition')`) any caller `requestedOutcome`
 *   that widens `githubWriteAllowed` (`false -> true`) or escapes `'answer'` / `readOnly: true`.
 * - Rejects malformed persisted `factoryExecution` payloads fail-closed.
 */
export function enforceSourceFactoryExecution(
  sourcePayload: unknown,
  requestedOutcome?: FactoryOutcome,
): EnforcedSourceFactoryExecution | null {
  if (!sourcePayload || typeof sourcePayload !== 'object' || Array.isArray(sourcePayload)) {
    return null
  }
  const payload = sourcePayload as Record<string, unknown>
  const schedule = payload.schedule && typeof payload.schedule === 'object' && !Array.isArray(payload.schedule)
    ? payload.schedule as Record<string, unknown>
    : null
  const isCodeReview = schedule?.codeReview === true

  let envelope: FactoryExecutionEnvelope | null = null
  if (payload.factoryExecution !== undefined) {
    const parsed = factoryExecutionEnvelopeSchema.safeParse(payload.factoryExecution)
    if (!parsed.success) throw new FactoryError('factoryTransition')
    envelope = parsed.data
  } else if (isCodeReview) {
    envelope = buildFactoryExecutionEnvelope({
      entrypoint: 'automation',
      taskKind: 'dispatch_task',
      codeReview: true,
      readOnly: true,
      hasRepository: false,
    })
  }
  if (!envelope) return null

  const sealedReadOnly = envelope.readOnly || isCodeReview || envelope.outcome === 'answer'
  const sealedGitHubWrite = !sealedReadOnly && envelope.githubWriteAllowed && factoryOutcomeAllowsGitHubWrite(envelope.outcome)
  const effectiveOutcome = requestedOutcome ?? (sealedReadOnly ? 'answer' : envelope.outcome)

  if (requestedOutcome !== undefined) {
    if (sealedReadOnly && requestedOutcome !== 'answer') {
      throw new FactoryError('factoryTransition')
    }
    if (!sealedGitHubWrite && factoryOutcomeAllowsGitHubWrite(requestedOutcome)) {
      throw new FactoryError('factoryTransition')
    }
  }

  const githubWriteAllowed = sealedGitHubWrite && factoryOutcomeAllowsGitHubWrite(effectiveOutcome)
  const readOnly = sealedReadOnly || effectiveOutcome === 'answer'
  const enforcedEnvelope = factoryExecutionEnvelopeSchema.parse({
    ...envelope,
    outcome: effectiveOutcome,
    initialStage: resolveBlueprintInitialStage(CORE_FACTORY_BLUEPRINT, {
      missingInformation: [],
      missingPermissions: [],
      needsSpec: false,
      outcome: effectiveOutcome,
    }),
    nextStageAfterExecute: evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
      currentInternalStage: 'execute',
      outcome: effectiveOutcome,
      reviewed: false,
    }).nextInternalStage ?? null,
    skipsReviewAndApproval: effectiveOutcome === 'answer',
    githubWriteAllowed,
    readOnly,
  })
  return { outcome: effectiveOutcome, readOnly, githubWriteAllowed, envelope: enforcedEnvelope }
}

/**
 * Resolves local run read-only and GitHub-write sealing from both the caller's
 * frozen definition and optional Factory dispatch context so local `answer` and
 * `deliverable` tasks suppress `admitRepositoryTask` / `run_publications`.
 */
export function resolveLocalRunSealing(input: {
  definitionReadOnly?: boolean
  definitionEnvelope?: FactoryExecutionEnvelope
  factoryContext?: {
    outcome?: FactoryOutcome
    readOnly?: boolean
    allowGitHubWrite?: boolean
    factoryExecution?: FactoryExecutionEnvelope
  }
}): {
  readOnly: boolean
  githubWriteBlocked: boolean
  sealedEnvelope: FactoryExecutionEnvelope | undefined
} {
  const readOnly = input.definitionReadOnly === true || input.factoryContext?.readOnly === true
  const githubWriteBlocked = readOnly
    || input.factoryContext?.allowGitHubWrite === false
    || input.definitionEnvelope?.githubWriteAllowed === false
  const sealedEnvelope = input.definitionEnvelope
    ?? input.factoryContext?.factoryExecution
    ?? (githubWriteBlocked && input.factoryContext
      ? buildFactoryExecutionEnvelope({
          entrypoint: 'thread',
          requestedOutcome: input.factoryContext.outcome ?? (readOnly ? 'answer' : 'deliverable'),
          readOnly,
          hasRepository: false,
        })
      : undefined)
  return { readOnly, githubWriteBlocked, sealedEnvelope }
}

/**
 * Checks local run replay parity when either the incoming dispatch or prior row
 * is read-only or GitHub-write-sealed (`deliverable` / `answer`). Returns `null`
 * when neither side is sealed so normal branch-publication replay matching runs.
 */
export function localRunSealingMatchesReplay(input: {
  readOnly: boolean
  githubWriteBlocked: boolean
  priorReadOnly?: boolean
  priorGitHubWriteAllowed?: boolean
  priorHasRepositoryAdmission: boolean
  sameRun: boolean
}): boolean | null {
  const priorBlocked = input.priorReadOnly === true || input.priorGitHubWriteAllowed === false
  if (!input.githubWriteBlocked && !priorBlocked) return null
  return (
    input.githubWriteBlocked
    && priorBlocked
    && input.readOnly === (input.priorReadOnly === true)
    && !input.priorHasRepositoryAdmission
    && input.sameRun
  )
}

/** Extracts a previously persisted Factory outcome from an `agentDefinition` JSON object. */
export function readAgentDefinitionFactoryOutcome(agentDefinition: unknown): FactoryOutcome | undefined {
  if (!agentDefinition || typeof agentDefinition !== 'object' || Array.isArray(agentDefinition)) return undefined
  const execution = (agentDefinition as Record<string, unknown>).factoryExecution
  if (!execution || typeof execution !== 'object' || Array.isArray(execution)) return undefined
  const raw = (execution as Record<string, unknown>).outcome
  return typeof raw === 'string' && (FACTORY_OUTCOMES as readonly string[]).includes(raw)
    ? raw as FactoryOutcome
    : undefined
}

/**
 * Projects a web subagent lifecycle state (`queued | running | needs_you | done | failed | stopped`)
 * through the unified Warp Factory `publicFactoryState` / `factoryWorkStatus` pipeline.
 */
export function buildWebSubagentExecutionEnvelope(
  state: string,
  requestedOutcome?: FactoryOutcome,
): FactoryExecutionEnvelope {
  switch (state) {
    case 'running':
      return buildFactoryExecutionEnvelope({
        entrypoint: 'web_subagent',
        requestedOutcome,
        stage: 'execute',
        taskStatus: 'running',
      })
    case 'needs_you':
      return buildFactoryExecutionEnvelope({
        entrypoint: 'web_subagent',
        requestedOutcome,
        stage: 'clarify',
        taskStatus: 'waiting',
      })
    case 'done':
      return buildFactoryExecutionEnvelope({
        entrypoint: 'web_subagent',
        requestedOutcome,
        stage: 'execute',
        taskStatus: 'passed',
      })
    case 'failed':
      return buildFactoryExecutionEnvelope({
        entrypoint: 'web_subagent',
        requestedOutcome,
        stage: 'execute',
        taskStatus: 'failed',
      })
    case 'stopped':
      return buildFactoryExecutionEnvelope({
        entrypoint: 'web_subagent',
        requestedOutcome,
        stage: 'execute',
        taskStatus: 'cancelled',
      })
    default:
      return buildFactoryExecutionEnvelope({
        entrypoint: 'web_subagent',
        requestedOutcome,
        stage: 'execute',
        taskStatus: 'pending',
      })
  }
}

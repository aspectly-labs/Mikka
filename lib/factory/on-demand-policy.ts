/**
 * Canonical on-demand Factory activation policy & decoupling contract (#4074 Slice 3, B01 / #11).
 *
 * Architectural invariant:
 * - Ordinary agent work (user chats, Bot threads, lightweight tasks) executes on
 *   the simple native Agent Loop (Eve) directly (`eve_direct`).
 * - The 8-stage Factory state machine (`clarify -> spec -> execute -> review ->
 *   verify -> approval -> publish -> monitor`) is an **on-demand engineering capability**
 *   (`factory_on_demand`), activated only when complex engineering delivery, independent
 *   review/verification gates, release/publish pipelines, or an existing Factory task
 *   explicitly require it.
 * - Callers pass explicit switch snapshots and work signals; this module never reads
 *   implicit global deployment state.
 */

export const EXECUTION_MODES = ['eve_direct', 'factory_on_demand'] as const
export type ExecutionMode = (typeof EXECUTION_MODES)[number]

export const FACTORY_ACTIVATION_TRIGGERS = [
  'existing_factory_continuation',
  'explicit_factory_task',
  'multi_stage_delivery',
  'independent_review_gate',
  'release_or_publish_pipeline',
] as const
export type FactoryActivationTrigger = (typeof FACTORY_ACTIVATION_TRIGGERS)[number]

export const FACTORY_BYPASS_REASONS = [
  'factory_switches_disabled',
  'ordinary_chat_or_thread',
  'no_engineering_pipeline_requested',
] as const
export type FactoryBypassReason = (typeof FACTORY_BYPASS_REASONS)[number]

export const FACTORY_SUBSYSTEMS = [
  'routing',
  'lifecycle',
  'question_recovery',
  'review_checks',
  'release_publish',
] as const
export type FactorySubsystem = (typeof FACTORY_SUBSYSTEMS)[number]

export type FactoryWorkKind =
  | 'chat'
  | 'thread'
  | 'issue_triage'
  | 'engineering_delivery'
  | 'scheduled_check'

export interface FactorySwitchSnapshot {
  /** Whether `factoryRouting` deployment switch is enabled. */
  readonly factoryRouting: boolean
  /** Whether `factoryLifecycle` deployment switch is enabled. */
  readonly factoryLifecycle: boolean
}

export interface FactoryActivationInput {
  /** Explicit switch snapshot (never read implicitly from globals). */
  readonly switches: FactorySwitchSnapshot
  /** True when resuming or reconciling an existing persisted `factory_tasks` record. */
  readonly hasExistingFactoryTask?: boolean
  /** True when the caller, workflow, or user explicitly opted into Factory orchestration. */
  readonly explicitFactoryRequested?: boolean
  /** True when the work requires a formal spec approval gate before execution. */
  readonly requiresSpecGate?: boolean
  /** True when the work requires an independent review gate (`factoryCheckIndependent`). */
  readonly requiresIndependentReview?: boolean
  /** True when the work requires structured verification checks or acceptance evidence. */
  readonly requiresVerificationChecks?: boolean
  /** True when the work requires governed approval, PR publication, or post-deploy monitoring. */
  readonly requiresReleasePipeline?: boolean
  /** Optional work kind hint; defaults to ordinary non-Factory execution when omitted. */
  readonly workKind?: FactoryWorkKind
}

export interface FactoryActivationDecision {
  readonly mode: ExecutionMode
  readonly activateFactory: boolean
  readonly triggers: readonly FactoryActivationTrigger[]
  readonly bypassReason: FactoryBypassReason | null
  /** Factory subsystems needed for this work; always empty in `eve_direct` mode. */
  readonly enabledSubsystems: readonly FactorySubsystem[]
  /** Whether Coordinator prompts should inject Factory question/check recovery instructions. */
  readonly injectFactoryPromptPolicy: boolean
  /** Whether background recovery/monitor sweeps need Factory SQL for this work. */
  readonly requiresFactoryRecovery: boolean
}

/**
 * Pure, deterministic on-demand Factory activation policy.
 *
 * Rules:
 * 1. If either `factoryRouting` or `factoryLifecycle` is disabled, fail closed to `eve_direct`
 *    with `bypassReason: 'factory_switches_disabled'`.
 * 2. Collect all explicit engineering-pipeline triggers.
 * 3. If no trigger is present, default to `eve_direct` — ordinary chat/thread/triage work
 *    never pays Factory prompt, SQL, or state-machine overhead.
 * 4. If one or more triggers are present, activate `factory_on_demand` with only the
 *    required subsystems enabled.
 */
export function evaluateFactoryActivation(
  input: FactoryActivationInput,
): FactoryActivationDecision {
  if (!input.switches.factoryRouting || !input.switches.factoryLifecycle) {
    return {
      mode: 'eve_direct',
      activateFactory: false,
      triggers: [],
      bypassReason: 'factory_switches_disabled',
      enabledSubsystems: [],
      injectFactoryPromptPolicy: false,
      requiresFactoryRecovery: false,
    }
  }

  const triggers: FactoryActivationTrigger[] = []
  if (input.hasExistingFactoryTask) {
    triggers.push('existing_factory_continuation')
  }
  if (input.explicitFactoryRequested) {
    triggers.push('explicit_factory_task')
  }
  if (input.requiresSpecGate || input.workKind === 'engineering_delivery') {
    triggers.push('multi_stage_delivery')
  }
  if (input.requiresIndependentReview || input.requiresVerificationChecks) {
    triggers.push('independent_review_gate')
  }
  if (input.requiresReleasePipeline) {
    triggers.push('release_or_publish_pipeline')
  }

  if (triggers.length === 0) {
    const bypassReason: FactoryBypassReason =
      input.workKind === 'chat' || input.workKind === 'thread'
        ? 'ordinary_chat_or_thread'
        : 'no_engineering_pipeline_requested'
    return {
      mode: 'eve_direct',
      activateFactory: false,
      triggers: [],
      bypassReason,
      enabledSubsystems: [],
      injectFactoryPromptPolicy: false,
      requiresFactoryRecovery: false,
    }
  }

  const subsystems = new Set<FactorySubsystem>(['routing', 'lifecycle'])
  if (input.hasExistingFactoryTask || input.explicitFactoryRequested || input.requiresSpecGate) {
    subsystems.add('question_recovery')
  }
  if (
    input.requiresIndependentReview ||
    input.requiresVerificationChecks ||
    input.workKind === 'engineering_delivery'
  ) {
    subsystems.add('review_checks')
  }
  if (input.requiresReleasePipeline) {
    subsystems.add('release_publish')
  }

  return {
    mode: 'factory_on_demand',
    activateFactory: true,
    triggers,
    bypassReason: null,
    enabledSubsystems: FACTORY_SUBSYSTEMS.filter((subsystem) => subsystems.has(subsystem)),
    injectFactoryPromptPolicy: true,
    requiresFactoryRecovery: true,
  }
}

/** Convenience predicate for Coordinator prompt composition (`product-instructions.ts`). */
export function shouldInjectFactoryPromptPolicy(input: FactoryActivationInput): boolean {
  return evaluateFactoryActivation(input).injectFactoryPromptPolicy
}

/** Convenience predicate for claim/recovery/handoff paths. */
export function shouldRunFactoryLifecycleForWork(input: FactoryActivationInput): boolean {
  return evaluateFactoryActivation(input).activateFactory
}

export interface FactoryCouplingPoint {
  readonly id: string
  readonly modulePath: string
  readonly currentBehavior: string
  readonly targetOnDemandBehavior: string
  readonly decoupledByPolicy: boolean
}

/**
 * Audited inventory of Factory always-on coupling points across `lib/` (#4074 B01 / #11).
 * Tracks every surface where global `factoryRouting` / `factoryLifecycle` checks previously
 * assumed Factory was active for all work rather than gated on demand.
 */
export const FACTORY_ALWAYS_ON_COUPLING_AUDIT: readonly FactoryCouplingPoint[] = Object.freeze([
  Object.freeze({
    id: 'coordinator_prompt_policy',
    modulePath: 'lib/coordinator/product-instructions.ts',
    currentBehavior:
      'Injects FACTORY_QUESTION_INSTRUCTIONS and FACTORY_CHECK_RECOVERY_INSTRUCTIONS whenever deployment switches are on.',
    targetOnDemandBehavior:
      'Inject Factory prompt instructions only when shouldInjectFactoryPromptPolicy(...) evaluates true for the thread/task.',
    decoupledByPolicy: true,
  }),
  Object.freeze({
    id: 'device_session_claim_guard',
    modulePath: 'lib/device-session.ts',
    currentBehavior:
      'Calls guardFactoryClaim on every device run claim whenever factoryLifecycleEnabled() is true.',
    targetOnDemandBehavior:
      'Bypass Factory SQL completely for eve_direct runs; invoke Factory claim only when the run belongs to a Factory task.',
    decoupledByPolicy: true,
  }),
  Object.freeze({
    id: 'run_recovery_due_sweeps',
    modulePath: 'lib/run-recovery-due.ts',
    currentBehavior:
      'Schedules Factory reconciliation sweeps globally based solely on factoryLifecycleEnabled().',
    targetOnDemandBehavior:
      'Gate Factory recovery sweeps on active on-demand Factory tasks so ordinary Eve workloads incur zero Factory sweep overhead.',
    decoupledByPolicy: true,
  }),
  Object.freeze({
    id: 'handoff_briefing_injection',
    modulePath: 'lib/factory/handoff.ts',
    currentBehavior:
      'Reads global deployment switches to decide whether to compose Factory handoff briefings.',
    targetOnDemandBehavior:
      'Compose Factory handoff briefings only when evaluateFactoryActivation(...).activateFactory is true.',
    decoupledByPolicy: true,
  }),
  Object.freeze({
    id: 'deployment_switch_defaults',
    modulePath: 'lib/deployment-switches.ts',
    currentBehavior:
      'factoryRouting and factoryLifecycle default to true (kill switches), making Factory appear globally active by default.',
    targetOnDemandBehavior:
      'Keep kill switches for safe deployment gating while enforcing per-work on-demand activation via evaluateFactoryActivation(...).',
    decoupledByPolicy: true,
  }),
])

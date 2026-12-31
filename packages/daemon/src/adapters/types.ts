// The one interface every harness adapter implements (ADR 0003). It is
// session-shaped on purpose: ACP (`session/new`, `session/prompt`,
// `session/cancel`, `session/load`, via @agentclientprotocol/sdk in Stage 1)
// and `codex app-server` (thread start / turn / interrupt / resume) both map
// onto start -> events -> send / cancel, plus `resume(sessionId)`. A
// follow-up run starts by continuing the earlier run's conversation
// (`StartOptions.continueSession`), so a run never ends the chat.
import type { ModelAccess } from "../agents/run-credential"
import type { RunMcpOptions } from '../agents/run-apps'
import type {
  HandoffReport,
  Harness,
  NativeAnswer,
  NativeQuestion,
  RunKind,
  RunInputBlock,
  RunPolicy,
  RunSkill,
  StopReason,
  ProviderFailure,
} from "@mikka/protocol"

import type { ToolApprovalGate } from "../agents/tool-approval"
import type { RunChunk } from "../chunks"
import type { ProfileRunSkill, SkillAssignmentReceipt } from '@mikka/protocol/skill'
import type { Logger } from "../log"
import type { RunMailbox } from '../run-mailbox'
import type { QuotaSignal } from '../runs/quota-exhausted'
import type { DaemonPreparationTiming } from '../tracing'

/**
 * Terminal event of a session; the daemon turns it into the run's end state.
 * A session that ends on its own is not success: the run only succeeds when
 * `stopReason` is `submitted` (the agent handed in its work explicitly).
 */
export interface ExitEvent {
  /** Host-captured failure; never accepted from a model handoff. */
  failureDetails?: import("@mikka/protocol/run-failure").RunFailure
  type: "exit"
  outcome: "succeeded" | "failed" | "cancelled"
  /** An adapter error may end its stream without proving the native process exited. */
  sessionExited?: false
  /** True only when a turn settled cleanly on a kept-warm persistent native session. */
  sessionIdle?: true
  /** Defaults: `turn_ended` for succeeded, `error` for failed. */
  stopReason?: StopReason
  error?: string
  /** Untrusted hand-in. Publication admits only the fields in AgentReport. */
  report?: unknown
  /** A failed session ended on the CLI's quota or rate-limit error (runs/quota-exhausted.ts). */
  quota?: QuotaSignal
  /** Terminal model-provider failure, after the CLI's bounded retry loop. Never model/tool output. */
  providerFailure?: ProviderFailure
}

/** The agent's part of the handoff report; the daemon adds the rest. */
export type AgentReport = Partial<
  Pick<
    HandoffReport,
    "awaitingCi" | "summary" | "openQuestions" | "nextStep" | "blockedOn" | "plan" | "criteria" | "question" | "previewDatabaseBranch" | "repositorySelection" | "reviewVerdict" | "visualEvidence"
  >
>

/** The callback belongs to the SDK call and never leaves this process. */
export interface PendingInput {
  request: NativeQuestion
  reply(answer?: NativeAnswer): boolean
}

/** Input opens/closes in order with the session's chunks, before its single exit. */
export type AgentEvent = { type: "chunk"; chunk: RunChunk } | { type: 'progress' } |
  { type: 'input'; pending: PendingInput } | { type: 'input_resolved'; requestId: string } | ExitEvent

interface AgentCapabilities {
  /** `send` can deliver a user message while a turn is running. */
  supportsInterject: boolean
  /**
   * `resume(sessionId)` continues a session after a daemon restart, and
   * `start` honours `continueSession`.
   */
  supportsResume: boolean
}

export interface SessionOptions extends ModelAccess, RunMcpOptions {
  /** Only a device supervisor can provide a reusable native transport. */
  localTurns?: import('../agents/local-sessions').LocalTurns
  /** Parent run context for asynchronous SDK callbacks after adapter startup. */
  traceContext?: import('@mikka/protocol/trace-context').RunTraceContext
  /** The run owner's own GitHub credential for git and gh; `branch` is the task branch a delivering run pushes. */
  github?: { endpoint: string; repository: string; branch?: string; subscribePr?: boolean; draft?: boolean; runToken?: string; issueId: string | null; token?: string; expiresAt?: string | null }
  /** Host-prepared native gh config; credentials renew in the background. */
  githubEnvironment?: Record<string, string>
  /** Trusted cloud runner: use the task machine's ordinary HOME and environment. */
  machineEnvironment?: true
  /** Add a refreshed credential to the existing in-memory output masker before use. */
  onCredential?(name: string, value: string): void
  /** Active in-memory secret masker for live adapter output streams. */
  masker?: () => import('../secret-mask').RunMasker | undefined
  /** Acceptance-only host receiver, passed only to the Mikka MCP child. */
  mcpHttpObservationUrl?: string
  /** Fixed container paths supplied by the hosted runner, never by the assignment. */
  githubRuntime?: { nodeBinary: string; ghBinary: string }
  /** Trusted, run-bound host gate. Never populated from model input. */
  toolApproval?: ToolApprovalGate
  /** Host-created run-bound control callbacks; no serialized token/URL/model input. */
  mailbox?: RunMailbox
  runId: string
  /** Question answers must not fall back to a fresh conversation. */
  requireSessionResume?: boolean
  /** The host-admitted objective for this Codex execution lease. */
  codexGoal?: import('@mikka/protocol/run').CodexGoalExecution
  /**
   * What the orchestrator dispatched this run for (ADR 0023). A `plan` run
   * is told to write a spec instead of code (ADR ORV-205).
   */
  kind?: RunKind
  standaloneThread?: boolean
  factoryCheck?: import('@mikka/protocol').RunAssignment['factoryCheck']
  /** The run's worktree; the CLI child runs here. */
  cwd: string
  /** Clean env from `buildChildEnv`; spawn with `extendEnv: false`. */
  env: Record<string, string>
  /** Explicit server-admitted variables; never inherited from a local host. */
  taskEnv?: Record<string, string>
  /** Supervisor-created loopback SDK endpoints; no raw protected values. */
  taskSecretEnv?: Record<string, string>
  log: Logger
  /** Repository domains bound to Claude's prepared options. */
  networkAllow?: readonly string[]
  /**
   * The workspace's agent policy from the assignment (ADR 0028): domains,
   * the CLI's own permission rules where it has them, the agent's rules.
   */
  policy?: RunPolicy
  /** Final policy digest from the independently verified server snapshot. */
  policyHash?: string
  /**
   * The skills the run was given (the assignment's `skills`). They are
   * written under the run dir and read into the agent's instructions.
   */
  skills?: readonly RunSkill[]
  skillReceipt?: SkillAssignmentReceipt
  /** Frozen Profile capabilities; only metadata enters the brief and the
   * pinned bodies are served by the `load_skill` Mikka tool. */
  profileSkills?: readonly ProfileRunSkill[]
  /** Repository Skill names the daemon pins from its own checkout. */
  repositorySkills?: readonly string[]
  /** Persist an authentic root-session protocol observation before more output is processed. */
  onRuntimeModel?: (sessionId: string, model: string) => void
  /** Mock harness only: fixture to replay. */
  fixture?: string
  /**
   * The model the CLI is asked to run, from the assignment (ADR 0060). It is
   * the model name the harness itself takes; unset means the CLI's own
   * default. A harness that cannot express one ignores it.
   */
  model?: string
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /** Server-verified serving speed tier (fast / ultrafast) passed to the native CLI. */
  serviceTier?: 'fast' | 'ultrafast'
  /** Native Codex Plan Mode for this run, including recovery of the same run. */
  planTask?: string
  /** The host can answer the harness's own question on this live session. */
  nativeInput?: boolean
}

/** Forward only the execution context each CLI can use, never the whole session. */
export function sessionRunContext(options: SessionOptions, harness: 'claude_code' | 'codex' | 'cursor') {
  const { github, githubEnvironment, mcp, kind, cwd, policy, policyHash, skills, skillReceipt, profileSkills, repositorySkills } = options
  const context = { harness, github, githubEnvironment, mcp, childPath: options.env.PATH, kind,
    worktree: cwd, policy, policyHash, skills, skillReceipt, profileSkills, repositorySkills }
  if (harness === 'cursor') return context
  const { mcpHttpObservationUrl, apps, githubRuntime, machineEnvironment, standaloneThread, factoryCheck, nativeInput } = options
  return { ...context, mcpHttpObservationUrl, apps, githubRuntime, machineEnvironment, standaloneThread, nativeInput,
    factoryCheck, mailboxEnabled: Boolean(options.mailbox) }
}

export interface StartOptions extends SessionOptions {
  /** Ordered user blocks for a fresh session only. The prompt is the last block. */
  inputContext?: readonly RunInputBlock[]
  prompt: string
  /** A continuation sends only the next turn to this session. A refused
   * resume must stop before any new conversation is opened. */
  continueSession?: {
    sessionId: string
    /** The run that last used the session (its run dir holds the harness home). */
    runId: string
    message: string
    /** New context for this message only. The session already holds earlier turns. */
    inputContext?: readonly RunInputBlock[]
    /** Optional control directive for `message` (compact, allowed slash command, or literal client_composed). */
    followUpControl?: import("@mikka/protocol").RunAssignment["followUpControl"]
  }
}

export interface SendOptions {
  mode?: "steer"
  inputContext?: readonly RunInputBlock[]
  /** Deliver text literally with no slash-command dispatch (`client_composed: true`). */
  clientComposed?: true
  /** Execute an allowed harness slash command directly. */
  slashCommand?: { name: string; args?: string }
}

export interface AgentSession {
  readonly sessionId: string
  /** Observed from the harness protocol, never copied from requested options. */
  readonly runtimeModel?: string | null
  /** Existing durable handoff replayed on restart; no new model turn ran. */
  readonly replayedHandoff?: true
  /** Single-consumer stream; ends after the `exit` event. */
  events(): AsyncIterable<AgentEvent>
  /** User message / interjection. */
  send(text: string, options?: SendOptions): Promise<void>
  /** Trigger real harness context compaction when supported (#3333). */
  compact?(instructions?: string): Promise<void>
  /** Persist a native Goal pause and interrupt its current turn. */
  pauseGoal?(goalId: string): Promise<void>
  cancel(): Promise<void>
  /**
   * Optional: the daemon stops consuming this session without ending it
   * (daemon shutdown); release processes and handles, keep it resumable.
   */
  detach?(): Promise<void>
}

/** One run's already-starting native session, with no task input released. */
export interface PreparedAgentStart {
  readonly ready: Promise<void>
  /** Present only after an opted-in early start settles; never rebased onto agent_start. */
  readonly preparationTiming?: DaemonPreparationTiming
  start(options: StartOptions): Promise<AgentSession>
  cancel(): Promise<void>
}

export interface AgentAdapter {
  readonly harness: Harness
  readonly capabilities: AgentCapabilities
  /** Host env var names this adapter's CLI needs (still subject to the deny list). */
  readonly envAllow: readonly string[]
  start(options: StartOptions): Promise<AgentSession>
  resume(sessionId: string, options: SessionOptions): Promise<AgentSession>
}

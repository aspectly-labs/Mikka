// A local subscription run receives the same run-bound gateway credential as a cloud task.
import type { Harness, RunAssignment } from "@mikka/protocol"
import { CodedError, findCodedError, logCodedError } from "@mikka/protocol/coded-error"
import type { UserErrorDetail } from "@mikka/protocol/user-error-codes"

import { ClaudeAdapter } from "./adapters/claude"
import { CodexAdapter } from "./adapters/codex"
import { CursorAdapter } from "./adapters/cursor"
import type { AgentAdapter, AgentSession, StartOptions } from "./adapters/types"
import { spawnCli } from "./agents/child"
import type { ComputerSpecProvider } from "./agents/run-context"
import { ensureHarness, harnessBinaryPath, harnessInstallState, type HarnessStore, type ManagedHarness } from "./harness-install"
import { hasBlueprintWorker, isSubscriptionGatewayCredential } from '@mikka/protocol/device'
import { preflightLocalSubscription } from './subscription-preflight'
import { requireRunToolApproval } from "./agents/tool-approval"
import { buildChildEnv } from "./env"
import { taskExecutionEnv } from '@mikka/protocol/task-env'
import { removeRunCredentials } from "./run-scratch"
import { matchesQuestionSession, matchesThreadSession } from './runs/thread-continuation'
import type { RunJournal } from './runs/journal'

type Detail = UserErrorDetail<"subscription_local_runtime_unavailable">
/** One code for the UI; the detail says which check failed, the cause is kept (decision 2026-11-05-0330). */
const unavailable = (detail: Detail, cause?: unknown) =>
  new CodedError("subscription_local_runtime_unavailable", { detail, cause })
const isUnavailable = (error: unknown): error is CodedError =>
  error instanceof CodedError && error.code === "subscription_local_runtime_unavailable"
/** A failure inside the adapter keeps the detail of a refusal it wraps (a later lease), else adapter_start_failed. */
const startFailed = (error: unknown) => isUnavailable(error) ? error
  : unavailable((findCodedError(error, "subscription_local_runtime_unavailable")?.detail as Detail | undefined) ?? "adapter_start_failed", error)

interface LocalDevice {
  stateDir: string
  store: HarnessStore
  allowInstall?: boolean
  binaries?: Partial<Record<Harness, string>>
  computerProvider?: ComputerSpecProvider
  journal?: Pick<RunJournal, 'get'>
}

/** Each device constructs its own adapters once. Credentials and session state stay per run. */
export function createLocalAdapters(host: LocalDevice) {
  if ("sandbox" in host) throw new TypeError("Custom agent launchers are unsupported")
  const { stateDir, binaries, computerProvider } = host
  async function binary(harness: ManagedHarness) {
    if (harnessInstallState(host.store, harness).state === 'installed') return harnessBinaryPath(host.store, harness)
    if (!host.allowInstall) throw unavailable('cli_missing')
    return ensureHarness(host.store, harness)
  }
  const adapters = new Map<Harness, AgentAdapter>([
    ["claude_code", new ClaudeAdapter({
      stateDir, binary: binaries?.claude_code, ensureBinary: () => binary("claude_code"), computerProvider,
    })],
    ["codex", new CodexAdapter({
      spawnCli, stateDir, binary: binaries?.codex, ensureBinary: () => binary("codex"), computerProvider,
    })],
    ["cursor", new CursorAdapter({ stateDir, binary: binaries?.cursor, computerProvider })],
  ])

  async function startSubscription(
    assignment: RunAssignment,
    options: StartOptions,
    launch?: (adapter: AgentAdapter, options: StartOptions) => Promise<AgentSession>,
  ): Promise<AgentSession> {
    const gate = requireRunToolApproval(options.runId, options.toolApproval)
    const selected = assignment.subscriptionBinding
    const kind = assignment.harness
    const adapter = adapters.get(kind)
    const credential = assignment.modelCredential
    const context = assignment.subscriptionContext
    if (!hasBlueprintWorker(assignment) || !adapter || !selected || !context || assignment.subscriptionLease || !isSubscriptionGatewayCredential(credential, kind === "codex" ? "openai" : "anthropic") ||
      context.route !== selected.route || options.runId !== assignment.runId || (kind !== "codex" && kind !== "claude_code") ||
      selected.route !== (kind === "codex" ? "codex_cli" : "claude_code_cli") ||
      (assignment.requireSessionResume ? !matchesQuestionSession(assignment, options, host.journal)
        : (assignment.resumeSessionId || options.continueSession) && !matchesThreadSession(assignment, options, host.journal))) throw unavailable("assignment_invalid")
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      removeRunCredentials(host.stateDir, assignment.runId)
    }
    const offRevoke = gate.onRevoke(close)
    try {
      if (!await gate.checkLive()) throw unavailable('run_closed')
      if (options.model !== undefined && context.modelId !== options.model) throw unavailable("model_mismatch")
      const clean = taskExecutionEnv(buildChildEnv({ host: options.env, runId: options.env.MIKKA_RUN_ID === undefined ? undefined : options.runId }), options)
      if (Object.entries(options.env).some(([name, value]) => clean[name] !== value)) throw unavailable("env_not_clean")
      const executable = binaries?.[kind] ?? await binary(kind)
      if (!await gate.checkLive()) throw unavailable('run_closed')
      const checked = await preflightLocalSubscription(kind, { store: host.store, scratchDir: stateDir, binary: executable })
      if (!checked.ready) throw checked.error
      if (!await gate.checkLive()) throw unavailable('run_closed')
      const startAdapter = launch ?? ((target, opts) => target.start(opts))
      const session = await startAdapter(adapter, {
        ...options, modelCredential: credential, subscriptionBinding: selected,
        ...(options.continueSession ? { requireSessionResume: true } : {}),
      })
      const finish = () => { offRevoke(); close() }
      let idleSettled = false
      return {
        sessionId: session.sessionId,
        get runtimeModel() { return session.runtimeModel },
        async *events() {
          try {
            for await (const event of session.events()) {
              if (event.type === 'exit' && event.sessionIdle) idleSettled = true
              yield event
            }
          } finally {
            offRevoke()
            if (!idleSettled) close()
          }
        },
        send: (text, sendOptions) => session.send(text, sendOptions),
        ...(session.compact ? { compact: (instructions?: string) => session.compact!(instructions) } : {}),
        ...(session.pauseGoal ? { pauseGoal: (goalId: string) => session.pauseGoal!(goalId) } : {}),
        ...(session.detach ? { detach: async () => { try { await session.detach!() } finally { finish() } } } : {}),
        cancel: async () => { try { await session.cancel() } finally { finish() } },
      }
    } catch (error) {
      offRevoke()
      close()
      const refusal = startFailed(error)
      logCodedError(refusal, { runId: assignment.runId, harness: kind }, options.log)
      throw refusal
    }
  }

  return { adapters, startSubscription }
}

// Keep native conversations open across local and hosted turns. The supervisor
// has already verified the predecessor, Worker and checkout. Never find a chat
// by role, "latest", provider history, model or machine name.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { AgentAdapter, AgentSession, ExitEvent, StartOptions } from '../adapters/types'
import { sessionRunContext } from '../adapters/types'
import { readJson, writeJsonAtomic } from '../fs-util'
import { assertSafeId } from '../ids'
import { removeRunCredentials } from '../run-scratch'
import { claimRunDir, type EventQueue } from './child'
import { carryHistory } from './harness-home'
import { mikkaMcpToolCatalogue } from './mikka-mcp-backend.mjs'
import { RunContext, runMcpProfile, runPaths, type ComputerSpecProvider, type McpServerSpec } from './run-context'
import { SessionGateway } from './session-gateway'
import { SessionMcp } from './session-mcp'
import { ToolApprovalGate } from './tool-approval'

type NativeHarness = 'codex' | 'claude_code' | 'cursor'

const CODEX_HISTORY = ['sessions', 'archived_sessions', 'session_index.jsonl']
const CLAUDE_HISTORY = ['projects']
const CURSOR_HISTORY = ['chats', 'projects']

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) out[key] = canonicalize(entry)
    }
    return out
  }
  return value
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}

function launchSettings(harness: AgentAdapter['harness'], options: StartOptions) {
  const { localCli, modelCredential, subscriptionBinding, machineEnvironment, apps, mailbox,
    github, githubEnvironment, skillReceipt, skills, mcp, planTask, codexGoal, factoryCheck,
    taskSecretEnv, taskEnv, continueSession, mcpHttpObservationUrl } = options
  // These require an explicit end-of-run contract, per-run timing collector, or
  // unproxied per-run gh wrapper; keep their native resume path.
  if ((github && !githubEnvironment?.GH_CONFIG_DIR && !machineEnvironment) ||
    planTask || codexGoal || factoryCheck || options.kind === 'acceptance' ||
    continueSession?.followUpControl?.kind === 'plan' ||
    mcpHttpObservationUrl || options.env.CLOUD_STARTUP_TIMING === '1') return
  const { MIKKA_RUN_ID: _run, ...env } = options.env
  const { cwd, model, effort, serviceTier, kind, standaloneThread, policy, policyHash,
    networkAllow, nativeInput, profileSkills, repositorySkills } = options
  // SessionGateway swaps the per-run upstream bearer/API key between turns
  // while keeping the CLI's loopback base URL stable; fingerprint protocol +
  // upstream baseUrl (never the per-run key) so Credits, API Keys and
  // Subscriptions reuse one live native process.
  const credentialTarget = modelCredential
    ? (modelCredential.kind === 'provider'
      ? { kind: 'provider' as const, protocol: modelCredential.protocol, baseUrl: modelCredential.baseUrl }
      : { kind: 'api_key' as const, keyHash: fingerprint(modelCredential.key) })
    : null
  return {
    harness,
    localCli: Boolean(localCli),
    machineEnvironment: Boolean(machineEnvironment),
    env,
    cwd,
    model,
    effort,
    serviceTier,
    kind,
    standaloneThread,
    policy,
    policyHash,
    networkAllow,
    nativeInput,
    profileSkills,
    repositorySkills,
    catalogue: mcp?.decisionCatalogue,
    credentialTarget,
    subscriptionBinding: subscriptionBinding ?? null,
    skillsHash: skills?.length ? fingerprint(skills) : null,
    skillReceiptHash: skillReceipt ? fingerprint(skillReceipt) : null,
    taskSecretEnvHash: taskSecretEnv && Object.keys(taskSecretEnv).length > 0 ? fingerprint(taskSecretEnv) : null,
    taskEnvHash: taskEnv && Object.keys(taskEnv).length > 0 ? fingerprint(taskEnv) : null,
    mailboxTools: mailbox ? mailbox.tools.map(tool => tool.name) : null,
    appsHash: apps ? fingerprint({
      apps: apps.apps.length ? { token: apps.token, entries: apps.apps } : null,
      servers: apps.servers ?? [],
    }) : null,
    hasGithubEnv: Boolean(githubEnvironment?.GH_CONFIG_DIR || (machineEnvironment && github)),
    repo: github && [github.repository, github.branch, github.subscribePr, github.draft, github.issueId],
  }
}

function propagateCodexMailboxReceipt(stateDir: string, priorRunId: string, nextRunId: string, sessionId: string) {
  const dir = join(stateDir, 'codex-mailbox')
  const priorFile = join(dir, `${assertSafeId('run id', priorRunId)}.json`)
  if (!existsSync(priorFile)) return
  const receipt = readJson(priorFile) as { version?: unknown; threadId?: unknown } | undefined
  if (!receipt || receipt.version !== 1 || receipt.threadId !== sessionId) return
  const nextFile = join(dir, `${assertSafeId('run id', nextRunId)}.json`)
  writeJsonAtomic(nextFile, { ...receipt, runId: nextRunId })
}

export interface LocalSessionStartOptions {
  onSessionClose?: () => void | Promise<void>
}

export class LocalTurns {
  readonly mcp = new SessionMcp()
  readonly computer?: SessionMcp
  readonly gateway?: SessionGateway
  readonly gate: ToolApprovalGate
  private active?: StartOptions
  private activeHandInTools?: ReadonlySet<string>
  private disconnect?: () => void
  private queue?: EventQueue
  private expired = false
  private keepAlive = true
  private closing?: Promise<void>
  private readonly trackedRuns = new Set<string>()
  private readonly closeHooks = new Set<() => void | Promise<void>>()
  private readonly rootRunId: string
  private lastRunId: string
  private lastLog: StartOptions['log']
  private readonly nativeHome: boolean
  context?: RunContext

  constructor(
    private readonly harness: NativeHarness,
    private readonly stateDir: string,
    options: StartOptions,
    computer?: McpServerSpec,
  ) {
    this.rootRunId = options.runId
    this.lastRunId = options.runId
    this.lastLog = options.log
    this.nativeHome = harness !== 'cursor' && Boolean(options.localCli || options.machineEnvironment)
    if (computer) this.computer = new SessionMcp()
    if (options.modelCredential?.kind === 'provider') {
      this.gateway = new SessionGateway(options.modelCredential.protocol)
    }
    this.gate = new ToolApprovalGate(options.runId, {
      isLive: () => this.active?.toolApproval?.checkLive() ?? false,
    })
    this.activate(options, computer)
  }

  onClose(hook: () => void | Promise<void>) {
    if (this.expired) {
      void Promise.resolve().then(hook).catch((error: unknown) => {
        this.lastLog.warn({ err: error, runId: this.lastRunId }, 'Native session close hook failed')
      })
      return
    }
    this.closeHooks.add(hook)
  }

  /** Ensure the active turn closes the native process cleanly instead of idling (e.g. pauseGoal). */
  preventIdle() {
    this.keepAlive = false
  }

  private activate(options: StartOptions, computer?: McpServerSpec) {
    this.trackedRuns.add(options.runId)
    this.lastRunId = options.runId
    this.lastLog = options.log
    if (computer) this.computer!.bind(computer, options.cwd)
    if (this.gateway && options.modelCredential?.kind === 'provider') {
      this.gateway.bind(options.modelCredential)
      options.onCredential?.('SESSION_GATEWAY_KEY', this.gateway.secret)
    }
    this.active = options
    this.disconnect = options.toolApproval?.onRevoke(() => this.gate.revoke())
  }

  bind(context: RunContext, handInTools?: ReadonlySet<string>) {
    this.context = context
    if (handInTools) this.activeHandInTools = handInTools
    this.mcp.bind(context.mcpServer(), context.worktree)
    return this.mcp.spec
  }

  idle(queue: EventQueue, event: Omit<ExitEvent, 'type'>) {
    const blockedStop = event.stopReason === 'quota_exhausted' || event.stopReason === 'goal_stopped'
      || event.stopReason === 'cancelled' || event.stopReason === 'error' || event.stopReason === 'provider_failure'
    if (!this.active || !this.keepAlive || this.expired || this.gate.revoked || event.outcome !== 'succeeded'
      || event.quota !== undefined || event.providerFailure !== undefined || blockedStop) return false
    this.disconnect?.()
    this.active = this.disconnect = this.context = this.activeHandInTools = undefined
    this.gateway?.unbind()
    this.mcp.unbind()
    this.computer?.unbind()
    this.queue = queue
    queue.idle(event)
    return true
  }

  get ready() { return !this.expired && this.keepAlive && !this.gate.revoked && this.queue?.idleTurn === true }

  async next(session: AgentSession, options: StartOptions, stateDir: string, harness: NativeHarness, computer?: McpServerSpec) {
    const { message, inputContext, followUpControl: control } = options.continueSession!
    const paths = runPaths(stateDir, options.runId)
    const runDir = await claimRunDir(paths)
    const ctxOptions = { ...sessionRunContext(options, harness), runDir, privateDir: paths.privateDir }
    const ctx = new RunContext(ctxOptions)
    ctx.assertLaunchInputs()
    ctx.clearHandoff()
    if (!this.ready || options.toolApproval?.revoked) throw new Error('Native session unavailable')
    const tools = harness === 'codex'
      ? new Set<string>(mikkaMcpToolCatalogue(runMcpProfile(ctxOptions)).map((tool: { name: string }) => tool.name))
      : undefined
    const previousRunId = this.lastRunId
    const previousLog = this.lastLog
    const hadRun = this.trackedRuns.has(options.runId)
    this.queue!.beginTurn()
    this.queue = undefined
    this.activate(options, computer)
    this.mcp.gitEnvironment(options.githubEnvironment)
    this.bind(ctx, tools)
    try {
      if (control?.kind === 'compact') {
        if (!session.compact) throw new Error('Native compaction unavailable')
        await session.compact(control.instructions)
      } else {
        await session.send(message, {
          inputContext,
          ...(control?.kind === 'client_composed' ? { clientComposed: true } : {}),
          ...(control?.kind === 'slash' ? { slashCommand: { name: control.name, args: control.args } } : {}),
        })
      }
      if (harness === 'codex' && options.mailbox) {
        propagateCodexMailboxReceipt(stateDir, options.continueSession!.runId, options.runId, session.sessionId)
      }
    } catch (error) {
      this.disconnect?.()
      this.active = this.disconnect = this.context = this.activeHandInTools = undefined
      this.lastRunId = previousRunId
      this.lastLog = previousLog
      if (!hadRun) this.trackedRuns.delete(options.runId)
      throw error
    }
  }

  get runId() { return this.active?.runId }

  get mailbox() { return this.active?.mailbox }

  get log() { return this.active?.log }

  get traceContext() { return this.active?.traceContext }

  get handInTools() { return this.activeHandInTools }

  get masker() { return this.active?.masker?.() }

  observeModel(sessionId: string, model: string) {
    this.active?.onRuntimeModel?.(sessionId, model)
  }

  /** Stop the active CLI cleanly before waiting for detach to flush history. */
  beginShutdown() {
    if (this.expired) return
    this.expired = true
    this.disconnect?.()
    this.disconnect = undefined
    this.gateway?.unbind()
    this.computer?.close()
    this.mcp.close()
    this.gate.revoke()
  }

  /** Copy isolated native history to the last turn's runDir once the CLI has exited. */
  syncHistoryAfterDetach() {
    if (this.nativeHome || this.lastRunId === this.rootRunId) return
    const fromRunDir = runPaths(this.stateDir, this.rootRunId).runDir
    const toRunDir = runPaths(this.stateDir, this.lastRunId).runDir
    if (this.harness === 'codex') {
      carryHistory(join(fromRunDir, 'codex-home'), join(toRunDir, 'codex-home'), CODEX_HISTORY)
    } else if (this.harness === 'claude_code') {
      carryHistory(join(fromRunDir, 'native-home', '.claude'), join(toRunDir, 'native-home', '.claude'), CLAUDE_HISTORY)
    } else if (this.harness === 'cursor') {
      carryHistory(join(fromRunDir, 'cursor-home'), join(toRunDir, 'cursor-home'), CURSOR_HISTORY)
    }
  }

  close(): Promise<void> {
    this.beginShutdown()
    if (this.closing !== undefined) return this.closing
    this.closing = (async () => {
      await this.gateway?.close()
      const hooks = [...this.closeHooks]
      this.closeHooks.clear()
      const results = await Promise.allSettled(hooks.map(hook => Promise.resolve().then(hook)))
      for (const result of results) {
        if (result.status === 'rejected') {
          this.lastLog.warn({ err: result.reason, runId: this.lastRunId }, 'Native session close hook failed')
        }
      }
      for (const runId of this.trackedRuns) removeRunCredentials(this.stateDir, runId)
    })()
    return this.closing
  }
}

interface Idle {
  turns: LocalTurns
  session: AgentSession
  settings: ReturnType<typeof launchSettings>
  log: StartOptions['log']
  timer?: NodeJS.Timeout
}

async function close(entry: Idle) {
  clearTimeout(entry.timer)
  entry.turns.beginShutdown()
  try { await entry.session.detach?.() }
  catch { entry.log.warn('Native client shutdown failed') }
  entry.turns.syncHistoryAfterDetach()
  await entry.turns.close()
}

/** One supervisor or hosted runner owns persistent native sessions for its signed-in scope. */
export class LocalSessions {
  private readonly idle = new Map<string, Idle>()
  private stopping = false

  constructor(private readonly idleMs = 5 * 60_000) {}

  get idleCount() { return this.idle.size }

  async start(
    adapter: AgentAdapter,
    options: StartOptions,
    stateDir: string,
    computerFor?: ComputerSpecProvider,
    sessionOptions?: LocalSessionStartOptions,
  ) {
    const { harness } = adapter
    if (harness !== 'codex' && harness !== 'claude_code' && harness !== 'cursor') return adapter.start(options)
    const settings = launchSettings(harness, options)
    const computer = settings ? computerFor?.(options.runId, options.policy) : undefined
    const prior = options.continueSession
    if (prior) {
      const item = this.idle.get(prior.runId)
      if (item) {
        this.idle.delete(prior.runId)
        clearTimeout(item.timer)
        if (settings && item.turns.ready && item.session.sessionId === prior.sessionId &&
          Boolean(item.turns.computer) === Boolean(computer) && isDeepStrictEqual(settings, item.settings)) {
          try {
            await item.turns.next(item.session, options, stateDir, harness, computer)
            if (sessionOptions?.onSessionClose) item.turns.onClose(sessionOptions.onSessionClose)
            item.log = options.log
            return this.track(options.runId, item)
          } catch (error) {
            await close(item)
            if (options.toolApproval?.revoked) throw error
            options.log.warn({ err: error, runId: options.runId }, 'Warm native session unavailable; falling back to native resume')
          }
        } else {
          await close(item)
        }
      }
    }
    if (!settings || this.stopping) return adapter.start(options)
    const turns = new LocalTurns(harness, stateDir, options, computer)
    if (sessionOptions?.onSessionClose) turns.onClose(sessionOptions.onSessionClose)
    try {
      await Promise.all([turns.mcp.listen(), turns.computer?.listen(), turns.gateway?.listen()])
      const session = await adapter.start({
        ...options,
        env: settings.env,
        modelCredential: turns.gateway ? turns.gateway.credential : options.modelCredential,
        localTurns: turns,
        githubEnvironment: turns.mcp.gitEnvironment(options.githubEnvironment),
        toolApproval: turns.gate,
        onRuntimeModel: (id, model) => turns.observeModel(id, model),
      })
      return this.track(options.runId, { session, turns, settings, log: options.log })
    } catch (error) {
      await turns.close()
      throw error
    }
  }

  private track(runId: string, item: Idle): AgentSession {
    const { idle, idleMs } = this
    const isStopping = () => this.stopping
    const { session, turns } = item
    const remove = () => {
      if (idle.get(runId) === item) idle.delete(runId)
      return close(item)
    }
    return {
      ...session,
      get runtimeModel() { return session.runtimeModel },
      async *events() {
        for await (const event of session.events()) {
          if (event.type === 'exit') {
            if (event.sessionIdle && turns.ready && !isStopping()) {
              idle.set(runId, item)
              item.timer = setTimeout(() => { void remove() }, idleMs).unref()
            } else {
              turns.syncHistoryAfterDetach()
              await turns.close()
            }
          }
          yield event
        }
      },
      ...(session.pauseGoal ? {
        async pauseGoal(goalId: string) {
          turns.preventIdle()
          await session.pauseGoal!(goalId)
        },
      } : {}),
      async cancel() {
        try { await session.cancel() } finally {
          turns.syncHistoryAfterDetach()
          await turns.close()
        }
      },
      detach: remove,
    }
  }

  async closeIdle() {
    const sessions = [...this.idle.values()]
    this.idle.clear()
    await Promise.all(sessions.map(close))
  }

  async stop() {
    this.stopping = true
    await this.closeIdle()
  }
}

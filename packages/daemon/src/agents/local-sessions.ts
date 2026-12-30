// Keep native conversations open across local turns. The supervisor has
// already verified the predecessor, Worker and checkout. Never find a chat by
// role, "latest", provider history, model or machine name.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { AgentAdapter, AgentSession, ExitEvent, StartOptions } from '../adapters/types'
import { sessionRunContext } from '../adapters/types'
import { claimRunDir, type EventQueue } from './child'
import { RunContext, runPaths, type ComputerSpecProvider, type McpServerSpec } from './run-context'
import { ToolApprovalGate } from './tool-approval'
import { SessionMcp } from './session-mcp'

type NativeHarness = 'codex' | 'claude_code' | 'cursor'

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function launchSettings(harness: AgentAdapter['harness'], options: StartOptions) {
  const { localCli, modelCredential, subscriptionBinding, machineEnvironment, apps, mailbox,
    github, githubEnvironment, skillReceipt, skills, mcp, planTask, codexGoal, factoryCheck,
    taskSecretEnv, continueSession } = options
  // These have a per-run transport, expiring bearer token, or explicit end-of-run
  // contract; keep their native resume path. Static credentials are SHA-256 fingerprinted below.
  if (machineEnvironment || (apps?.apps.length ?? 0) > 0 || (github && !githubEnvironment?.GH_CONFIG_DIR) ||
    skillReceipt || planTask || codexGoal || factoryCheck || options.kind === 'acceptance' ||
    Object.keys(taskSecretEnv ?? {}).length || continueSession?.followUpControl?.kind === 'plan') return
  const { MIKKA_RUN_ID: _run, ...env } = options.env
  const { cwd, model, effort, serviceTier, kind, standaloneThread, policy, policyHash,
    networkAllow, nativeInput, profileSkills, repositorySkills } = options
  return {
    harness, localCli: Boolean(localCli), env, cwd, model, effort, serviceTier, kind, standaloneThread,
    policy, policyHash, networkAllow, nativeInput, profileSkills, repositorySkills,
    catalogue: mcp?.decisionCatalogue,
    credentialHash: modelCredential ? fingerprint(modelCredential) : null,
    subscriptionBinding: subscriptionBinding ?? null,
    skillsHash: skills?.length ? fingerprint(skills) : null,
    mailboxTools: mailbox ? mailbox.tools.map(tool => tool.name) : null,
    appsServersHash: apps?.servers?.length ? fingerprint(apps.servers) : null,
    hasGithubEnv: Boolean(githubEnvironment?.GH_CONFIG_DIR),
    repo: github && [github.repository, github.branch, github.subscribePr, github.draft, github.issueId],
  }
}

export class LocalTurns {
  readonly mcp = new SessionMcp()
  readonly computer?: SessionMcp
  readonly gate: ToolApprovalGate
  private active?: StartOptions
  private disconnect?: () => void
  private queue?: EventQueue
  private expired = false
  context?: RunContext

  constructor(options: StartOptions, computer?: McpServerSpec) {
    if (computer) this.computer = new SessionMcp()
    this.gate = new ToolApprovalGate(options.runId, {
      isLive: () => this.active?.toolApproval?.checkLive() ?? false,
    })
    this.activate(options, computer)
  }

  private activate(options: StartOptions, computer?: McpServerSpec) {
    if (computer) this.computer!.bind(computer, options.cwd)
    this.active = options
    this.disconnect = options.toolApproval?.onRevoke(() => this.gate.revoke())
  }

  bind(context: RunContext) {
    this.context = context
    this.mcp.bind(context.mcpServer(), context.worktree)
    return this.mcp.spec
  }

  idle(queue: EventQueue, event: Omit<ExitEvent, 'type'>) {
    if (!this.active || this.expired || this.gate.revoked || event.outcome !== 'succeeded') return false
    this.disconnect?.()
    this.active = this.disconnect = this.context = undefined
    this.mcp.unbind()
    this.computer?.unbind()
    this.queue = queue
    queue.idle(event)
    return true
  }

  get ready() { return !this.expired && !this.gate.revoked && this.queue?.idleTurn === true }

  async next(session: AgentSession, options: StartOptions, stateDir: string, harness: NativeHarness, computer?: McpServerSpec) {
    const { message, inputContext, followUpControl: control } = options.continueSession!
    const paths = runPaths(stateDir, options.runId)
    const runDir = await claimRunDir(paths)
    const ctx = new RunContext({ ...sessionRunContext(options, harness), runDir, privateDir: paths.privateDir })
    ctx.assertLaunchInputs()
    ctx.clearHandoff()
    if (!this.ready || options.toolApproval?.revoked) throw new Error('Native session unavailable')
    this.queue!.beginTurn()
    this.queue = undefined
    this.activate(options, computer)
    this.mcp.gitEnvironment(options.githubEnvironment)
    this.bind(ctx)
    if (control?.kind === 'compact') {
      if (!session.compact) throw new Error('Native compaction unavailable')
      await session.compact(control.instructions)
    } else {
      await session.send(message, { inputContext,
        ...(control?.kind === 'client_composed' ? { clientComposed: true } : {}),
        ...(control?.kind === 'slash' ? { slashCommand: { name: control.name, args: control.args } } : {}),
      })
    }
  }

  get runId() { return this.active?.runId }

  get mailbox() { return this.active?.mailbox }

  observeModel(sessionId: string, model: string) {
    this.active?.onRuntimeModel?.(sessionId, model)
  }

  close() {
    if (this.expired) return
    this.expired = true
    this.disconnect?.()
    this.computer?.close()
    this.mcp.close()
    this.gate.revoke()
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
  entry.turns.close()
  try { await entry.session.detach?.() }
  catch { entry.log.warn('Native client shutdown failed') }
}

/** One supervisor belongs to a single signed-in device. */
export class LocalSessions {
  private readonly idle = new Map<string, Idle>()
  private stopping = false

  constructor(private readonly idleMs = 5 * 60_000) {}

  async start(adapter: AgentAdapter, options: StartOptions, stateDir: string, computerFor?: ComputerSpecProvider) {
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
            item.log = options.log
            return this.track(options.runId, item)
          } catch (error) { await close(item); throw error }
        }
        await close(item)
      }
    }
    if (!settings || this.stopping) return adapter.start(options)
    const turns = new LocalTurns(options, computer)
    try {
      await Promise.all([turns.mcp.listen(), turns.computer?.listen()])
      const session = await adapter.start({ ...options, env: settings.env, localTurns: turns,
        githubEnvironment: turns.mcp.gitEnvironment(options.githubEnvironment),
        toolApproval: turns.gate, onRuntimeModel: (id, model) => turns.observeModel(id, model) })
      return this.track(options.runId, { session, turns, settings, log: options.log })
    } catch (error) { turns.close(); throw error }
  }

  private track(runId: string, item: Idle): AgentSession {
    const owner = this
    const { session, turns } = item
    const remove = () => {
      if (owner.idle.get(runId) === item) owner.idle.delete(runId)
      return close(item)
    }
    return {
      ...session,
      get runtimeModel() { return session.runtimeModel },
      async *events() {
        for await (const event of session.events()) {
          if (event.type === 'exit') {
            if (turns.ready && !owner.stopping) {
              owner.idle.set(runId, item)
              item.timer = setTimeout(() => { void remove() }, owner.idleMs).unref()
            } else turns.close()
          }
          yield event
        }
      },
      async cancel() {
        try { await session.cancel() } finally { turns.close() }
      },
      detach: remove,
    }
  }

  async stop() {
    this.stopping = true
    const sessions = [...this.idle.values()]
    this.idle.clear()
    await Promise.all(sessions.map(close))
  }
}

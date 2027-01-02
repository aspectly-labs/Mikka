import { isTerminalRunState } from '@mikka/protocol'
import type { ThreadCheckoutCommand } from '@mikka/protocol/device'
import { checkoutEnvironmentRepositories, prepareThreadRepositories } from './environment-repositories'
import type { Logger } from './log'
import type { RepositoryStore } from './repositories'
import type { RunAssignment, ServerLink } from './server-link'
import type { WorktreeManager } from './worktrees'

export interface ThreadCheckoutDeps {
  worktrees: () => WorktreeManager
  repositories: () => RepositoryStore
  link: () => ServerLink
  log: () => Logger
  lifetimeSignal: AbortSignal
  isStopped: () => boolean
  hasActiveThreadRun: (threadId: string) => boolean
  redialSession: () => void
}

/** Coordinates first-send thread worktree pre-creation and serializes with worker claims. */
export class ThreadCheckoutCoordinator {
  private readonly inFlight = new Map<string, { attemptId: string; signal: AbortSignal; done: Promise<void> }>()
  private lastAck?: string
  private sessionSignal: AbortSignal

  constructor(private readonly deps: ThreadCheckoutDeps) {
    this.sessionSignal = deps.lifetimeSignal
  }

  setSessionSignal(signal: AbortSignal) {
    this.sessionSignal = signal
  }

  get size() {
    return this.inFlight.size
  }

  async waitForThread(threadId: string | undefined) {
    while (threadId && this.inFlight.has(threadId)) await this.inFlight.get(threadId)!.done
  }

  async drain() {
    // Every tracked `done` promise catches and settles internally without rejecting.
    await Promise.all([...this.inFlight.values()].map(checkout => checkout.done))
  }

  prepare(deviceId: string, command: ThreadCheckoutCommand, readSignal: AbortSignal) {
    const { threadId, attemptId, repositories } = command
    if (this.deps.hasActiveThreadRun(threadId)) return
    const previous = this.inFlight.get(threadId)
    if (this.lastAck === attemptId || (previous?.attemptId === attemptId && !previous.signal.aborted)) return
    const signal = AbortSignal.any([this.deps.lifetimeSignal, this.sessionSignal, readSignal])
    const link = this.deps.link()
    const done = (async () => {
      // A replacement session must let the interrupted Git process settle first.
      await previous?.done
      if (signal.aborted || this.deps.isStopped()) return
      let state: 'ready' | 'failed' = 'ready'
      try {
        await prepareThreadRepositories(this.deps.worktrees(), this.deps.repositories(), threadId, repositories, async key => {
          if (!link.threadCheckoutLease) throw new Error('Environment repository authorization unavailable')
          return (await link.threadCheckoutLease(deviceId, attemptId, key, signal)).token
        }, signal, false)
      } catch {
        // Never forward Git diagnostics or credential details.
        state = 'failed'
      }
      if (signal.aborted || this.deps.isStopped()) return
      await link.ackCommands(deviceId, [], [], { attemptId, state }, signal)
      this.lastAck = attemptId
    })().catch(() => {
      if (signal.aborted || this.deps.isStopped()) return
      this.deps.log().warn('Thread checkout receipt unavailable; redialing')
      this.deps.redialSession()
    }).finally(() => {
      if (this.inFlight.get(threadId)?.done === done) this.inFlight.delete(threadId)
    })
    this.inFlight.set(threadId, { attemptId, signal, done })
  }
}

export function hasNonTerminalThreadRun(runs: ReadonlyArray<{ threadId?: string; state: Parameters<typeof isTerminalRunState>[0] }>, threadId: string) {
  return runs.some(run => run.threadId === threadId && !isTerminalRunState(run.state))
}

export function prepareRunEnvironmentRepositories(
  deps: { worktrees: WorktreeManager; repositories: RepositoryStore; link: ServerLink; deviceId: () => string | undefined },
  assignment: RunAssignment,
  root: string,
  signal: AbortSignal,
  existing?: boolean,
) {
  const repositories = assignment.projectEnvironment!.startupRepositories!
  const readToken = async (key: string) => {
    const deviceId = deps.deviceId()
    if (!deviceId || !deps.link.githubLease) throw new Error('Environment repository authorization unavailable')
    return (await deps.link.githubLease(deviceId, assignment.runId, signal, key)).token
  }
  if (assignment.projectEnvironment?.threadScoped && assignment.threadId)
    return prepareThreadRepositories(deps.worktrees, deps.repositories, assignment.threadId, repositories, readToken, signal, existing)
  return checkoutEnvironmentRepositories(root, repositories, readToken, signal)
}

import { hasThreadSiblings, threadRepositoryChanges } from './thread-changes'
import { LocalSessions } from '../agents/local-sessions'
import { checkThreadSource, threadContinuation } from './thread-continuation'
import type { RepositoryGitTiming, RepositoryTimingObserver } from '../repository-git-timing'
import { toolDuration } from '../tool-duration'
import { captureRunFailure, type RunFailure } from "@mikka/protocol/run-failure"
import { DAEMON_VERSION } from "../paths"
// Run supervisor: owns the run state machine
//   queued -> preparing -> running <-> waiting_input -> finishing -> succeeded
//   running -> stopped | failed | cancelled (and finishing -> failed on verify)
// writes every transition to the journal (for resume) and to the outbox
// (for the server), and drives adapter sessions. Every terminal transition
// goes through `finish` with an explicit stop reason and sends one
// completion (stop reason + handoff report) to the server, which decides the
// issue's next step; the daemon never writes issue state. A session that
// just ends is `turn_ended`, not success.
//
// Liveness: a claimed run is held while the device session socket is open
// (decision 2026-11-17-2215). When the socket drops, every held run gets a
// local deadline of the drop plus DEVICE_SESSION_LOCAL_GRACE_MS; a socket that
// opens again first clears it. `check()` stops a run past that deadline (or
// its server lease) as `device_lost`, and one that made no progress for
// `stallMs` as `timeout`. Nothing is renewed over HTTP.
//
// Stopping the daemon never waits on an adapter: each run races its next
// session event against an abort signal, and `stop()` gives runs a bounded
// grace period. A session that ignores `cancel()` is detached after
// `CANCEL_GRACE_MS` and the run ends as cancelled (or its forced reason).
//
// Messages (ADR 0018): the run's output is cut into assistant messages with
// `start` / `finish` chunks. A message a person sends to the agent closes the
// one in progress at the next point where no text, reasoning or tool call is
// still open, so the agent's reply starts a new message after theirs; the
// run's end closes the last one. Run-state chunks are transient.
//
// The handoff report's verify result is always the daemon's own: only the
// agent's summary, open questions, next step and blocker are taken from the
// agent. An explicitly approved, pushed submission can finish unverified;
// its report keeps `not_run`, and the server may open only a draft PR.
import { runMcpOptions } from '../agents/run-apps'
import { startTaskSecretBridge, type TaskSecretBridge } from '../task-secret-bridge'
import { taskExecutionEnv } from '@mikka/protocol/task-env'
import { materializeChatFiles, type DownloadedChatFile } from '../agents/chat-files'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { materializeRunInput, sensitiveRunInput } from '../agents/run-input'
import { checkExecutionInputs, fixedCandidateSha, fixedCheckSnapshot } from "./check"
import { verifySkillAssignment, verifySkillResume, verifyMountedSkill } from '@mikka/protocol/node-skill-artifact'
import type { SkillReceiptRevalidation } from '@mikka/protocol/skill'
import { runPaths, type ComputerSpecProvider } from "../agents/run-context"
import { removeRunCredentials } from "../run-scratch"
import { createRunMasker, type RunMasker } from "../secret-mask"
import { SKILLS_DIR, SKILL_BODY_FILE, skillSlug } from "@mikka/protocol/skill"
import { runSkillMount, runExecution, runRuntime } from "@mikka/protocol/run"
import { ProviderFailureError, type ProviderFailure } from "@mikka/protocol/provider-failure"
import { CodedError } from "@mikka/protocol/coded-error"
import { isClaudeGoalControl } from "@mikka/protocol/slash-commands"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { withRunGitCredentials } from '../agents/github-runtime'

import {
  hasBlueprintWorker,
  hasRequiredModelCredential,
  isTerminalRunState,
  runCheckpointReceiptFor,
  type HandoffReport,
  type Harness,
  type NativeAnswer,
  type RunPatch,
  type RunCheckpoint,
  type RunCheckpointReceipt,
  type RunState,
  type RunSummary,
  type StopReason,
} from "@mikka/protocol"

import {
  applyCheckpoint,
  assertCheckpointFresh,
  CheckpointRecoveryError,
  hasCommit,
  headCommit,
  takeCheckpoint,
} from "../agents/checkpoint"
import type {
  AgentAdapter,
  AgentEvent,
  AgentSession,
  PendingInput,
  StartOptions,
  PreparedAgentStart,
} from "../adapters/types"
import { runStageChunk, runStateChunk, trackParts, type RunChunk, type RunStage } from "../chunks"
import { buildChildEnv } from "../env"
import { assertRunWorktree, snapshotTree } from "../agents/publish"
import {
  HarnessNotSupportedError,
  InvalidIdError,
  InvalidRepositoryError,
  RunNotFoundError,
  type DaemonError,
} from "../errors"
import { isSafeId } from "../ids"
import type { Logger } from "../log"
import type { Outbox, OutboxItem } from "../outbox"
import { pushDecision, runPolicy } from "../permissions"
import {
  DEVICE_SESSION_LOCAL_GRACE_MS,
  type DeviceRepo,
  type RunAssignment,
} from "../server-link"
import { existsSync } from 'node:fs'
import { WORKTREE_INCLUDE_FILE, type WorktreeManager } from "../worktrees"
import type { JournalEntry, RunJournal } from "./journal"
import type { ToolApprovalGate } from "../agents/tool-approval"
import type { PreparedRunGitHub } from '../agents/local-github'
import { assertMailboxRunAuthority, mailboxNoticeText, type RunMailbox } from '../run-mailbox'
import type { RunDrive } from '../run-drive'
import { daemonTracer, runIdHash, type DaemonStartupTiming, type SpanHandle } from '../tracing'
import { runDiagnosticsEnabled, runRuntimeTimings, type RunRuntimeObservation, type RunRuntimeTiming } from '../run-runtime-timing'

import { baseReport, finishRun, verifyAndPublish, type PublicationDeps } from './publication'
import { createAssignmentMasker, planCardChunks, redactRunLogError } from './run-output'
import { WorkspaceWaitCancelledError, type WorkspaceControl } from './workspace-control'
import { EnvironmentCheckoutCancelled } from '../environment-repositories'

export interface SupervisorDeps extends PublicationDeps {
  computerProvider?: ComputerSpecProvider
  runActivityChanged?(active: boolean): void
  /** Invoked once a run opens its native session and enters `running`. */
  onSessionReady?(runId: string): void
  /** Closes kept-warm idle sessions owned by the hosted runner. */
  closeHostedIdleSessions?(): Promise<void>
  acquireWorkspaceControl?(assignment: RunAssignment, signal: AbortSignal, onLost: () => void): Promise<WorkspaceControl>
  /** Trusted candidate launcher opt-in, shared with the official CLI collector. */
  collectCliTiming?: boolean
  downloadChatFile?(assignment: RunAssignment, id: string, signal: AbortSignal): Promise<DownloadedChatFile>
  /** Existing authenticated checkpoint route, before terminal completion releases the lease. */
  saveCheckpoint?(runId: string, checkpoint: RunCheckpoint): Promise<RunCheckpointReceipt | void>
  journal: RunJournal
  outbox: Outbox
  worktrees: WorktreeManager
  adapters: ReadonlyMap<Harness, AgentAdapter>
  /** Hosted subscription runs never fall back to local CLI authentication. */
  startSubscription?(assignment:RunAssignment,options:StartOptions,launch?:(adapter:AgentAdapter,options:StartOptions)=>Promise<AgentSession>):Promise<AgentSession>
  /** Hosted fresh Claude only: no task frame before start consumes final options. */
  prepareSubscription?(assignment: RunAssignment, options: StartOptions, signal: AbortSignal): PreparedAgentStart
  /** The task VM prepares its actual API key and starts the official CLI directly. */
  startCredential?(assignment:RunAssignment,options:StartOptions):Promise<AgentSession>
  prepareRunMailbox?(assignment: RunAssignment, signal: AbortSignal, check: () => void): Promise<RunMailbox | undefined>
  prepareRunDrive?(assignment: RunAssignment, signal: AbortSignal): Promise<RunDrive | undefined>
  /** Fresh policy validation before worktree/setup/agent effects, including resume. */
  verifyRunPolicy?(assignment: RunAssignment, signal: AbortSignal): Promise<unknown>
  prepareRunToolApproval?(assignment: RunAssignment, signal: AbortSignal, check: () => void, worktree?: string): Promise<ToolApprovalGate>
  /** Once per local run, retained through verification and publication. */
  prepareRunGitHub?(assignment: RunAssignment, signal: AbortSignal, onCredential: (name: string, value: string) => void): Promise<PreparedRunGitHub | undefined>
  bootstrap?(worktree:string,repo:DeviceRepo):Promise<string>
  /** Resolve only daemon-owned cache paths (or a trusted hosted workspace). */
  repository: (assignment: RunAssignment) => DeviceRepo
  /** A fresh hosted claim may overlap remote reads with policyReady. Any
   * empty-repository creation/push must await that same authorization. */
  prepareRepository: (assignment: RunAssignment, signal: AbortSignal, githubEnvironment?: Record<string, string>, policyReady?: Promise<unknown>, onRepositoryTiming?: RepositoryTimingObserver) => Promise<void>
  prepareEnvironmentRepositories?: (assignment: RunAssignment, root: string, signal: AbortSignal, existing: boolean) => Promise<void | (() => Promise<void>)>
  baseRef: (assignment: RunAssignment) => Promise<string>
  log: Logger
  /** Uploads what the run's agent queued with `submit_capture` (`captures.ts`). */
  captures?: { flush(runId: string, existingOnly?: boolean, signal?: AbortSignal): Promise<void> }
  revalidateSkillAssignment?:(assignment:RunAssignment)=>Promise<SkillReceiptRevalidation>
  /** Watchdog: no progress for this long stops the run (`timeout`). */
  stallMs?: number
  /** How long `stop()` waits for runs to let go (default 3 s). */
  stopGraceMs?: number
  /** How long a cancelled session may take to exit (default 10 s). */
  cancelGraceMs?: number
}

const DEFAULT_STALL_MS = 10 * 60_000
const DEFAULT_STOP_GRACE_MS = 3_000
const DEFAULT_CANCEL_GRACE_MS = 10_000
type SessionEvidence = Pick<JournalEntry, "skillMount" | "runtime" | "execution" | "questionResumeState">

interface ActiveRun {
  workspaceControl?: WorkspaceControl
  removeEnvironmentRepositories?: () => Promise<void>
  secretBridge?: TaskSecretBridge
  runtimeTiming?: RunRuntimeObservation
  github?: PreparedRunGitHub
  toolApproval?: ToolApprovalGate
  /** The run's trace span; its outcome is the stop reason. */
  span?: SpanHandle
  mailbox?: RunMailbox
  /** Shared Drive folders mirrored under ~/.mikka/drive. */
  drive?: RunDrive
  mailboxPreparing?: Promise<RunMailbox | undefined>
  mailboxAbort?: AbortController
  mailboxClosing?: Promise<void>
  /** Only a fresh hosted claim's read-only clone/fetch overlaps entry policy. */
  repositoryPreparing?: { abort: AbortController; done: Promise<void>; allowEffects(): void; refuseEffects(reason: unknown): void }
  sessionPreparing?: Promise<PreparedAgentStart>
  prewarmAbort?: AbortController
  preparedClosing?: Promise<void>
  /** #4072. Only a fresh negotiated claim can prove no native startup
   * was attempted. A partially initialized checkout cannot be certified. */
  prelaunch?: 'absent' | 'initializing' | 'ready'
  session: AgentSession | null
  /** SDK callbacks are bound to this process and never journaled. */
  inputs: Map<string, PendingInput>
  observedModel?: string
  /** Event consumption ended; cancellation grace cannot cover host publication. */
  sessionEnded?: boolean
  /** An actual adapter exit, never an exhausted stream or forced detachment. */
  sessionExited?: boolean
  /** Clean turn settlement on a kept-warm persistent native session. */
  sessionIdle?: boolean
  /** Constructed by this supervisor after finishing work and the final upload. */
  safePoint?: HandoffReport['safePoint']
  cancelRequested: boolean
  /** Set when the watchdog or the lease stopped the run. */
  forcedStop?: StopReason
  lastProgressAt: number
  done: Promise<void>
  /** Also aborts verification and publication immediately after the CLI exits. */
  abort: AbortController
  cancelTimer?: NodeJS.Timeout
  /** The repo checkout the run's worktree belongs to. */
  repoPath: string
  /** A tool call finished since the last checkpoint. */
  checkpointDue?: boolean
  checkpointing?: Promise<{ ready: boolean; receipt: RunCheckpointReceipt | void } | undefined>
  lastCheckpointAt?: number
  /** Tree of the last checkpoint taken; unchanged trees are not sent. */
  lastCheckpointTree?: string
  lastCheckpointHead?: string | null
  turnFiles?: string[]
  unavailableRepositories?: string[]
}

function waitingForInput(run: ActiveRun) {
  for (const { request } of run.inputs.values())
    if (request.method === 'AskUserQuestion' || request.params.isBlocking) return true
  return false
}

/** A run with no tool call in this long still gets a checkpoint when it changed. */
export const CHECKPOINT_EVERY_MS = 2 * 60_000

export class RunSupervisor {
  private readonly localSessions = new LocalSessions()
  private active = new Map<string, ActiveRun>()
  /** Server lease expiry per held run (ms); runs without a server lease are absent. */
  private leases = new Map<string, number>()
  /** Set while the device session socket is down: when held runs lose their lease. */
  private sessionDeadline: number | null = null
  private stopping = false
  /** Runs with an assistant message in progress (`start` sent, no `finish`). */
  private openMessages = new Set<string>()
  /** Per run: text / reasoning ids and tool calls still open in that message. */
  private openParts = new Map<string, Set<string>>()
  /** Runs with injected workspace secrets: their output is masked before the outbox (../secret-mask). */
  private maskers = new Map<string, RunMasker>()
  /** Runs whose message ends at the next safe point (a person wrote). */
  private cutMessages = new Set<string>()
  /** Aborted by `stop()`: kills a running verify command. */
  private stopController = new AbortController()
  private blockedSkillResumes = new Set<string>()

  constructor(private readonly deps: SupervisorDeps) {}

  summary(entry: JournalEntry): RunSummary {
    return {
      runId: entry.assignment.runId,
      issueId: entry.assignment.issueId,
      ...(entry.assignment.threadId ? { threadId: entry.assignment.threadId } : {}),
      harness: entry.assignment.harness,
      state: entry.state,
      worktree: entry.worktree,
      sessionId: entry.sessionId,
      chunks: entry.lastSeq,
      error: entry.error,
      ...(entry.stopReason ? { stopReason: entry.stopReason } : {}),
      ...this.liveness(entry.assignment.runId),
    }
  }

  private liveness(runId: string) {
    const lease = this.leaseExpiry(runId)
    const run = this.active.get(runId)
    return {
      ...(lease !== undefined && Number.isFinite(lease)
        ? { leaseExpiresAt: new Date(lease).toISOString() }
        : {}),
      ...(run
        ? { lastProgressAt: new Date(run.lastProgressAt).toISOString() }
        : {}),
    }
  }

  /**
   * When a held run's local lease ends: its server lease, or the session
   * deadline while the socket is down. Undefined for a run the server never
   * leased (local dev runs); Infinity while the session is open.
   */
  private leaseExpiry(runId: string): number | undefined {
    const lease = this.leases.get(runId)
    if (lease === undefined) return undefined
    return Math.min(lease, this.sessionDeadline ?? Number.POSITIVE_INFINITY)
  }

  /** The device session socket opened: held runs keep their lease while it stays open. */
  sessionOpened() {
    this.sessionDeadline = null
  }

  /**
   * The device session socket is down since `at`. Held runs stop as
   * `device_lost` once it stays down for DEVICE_SESSION_LOCAL_GRACE_MS; a
   * later drop never extends an earlier deadline.
   */
  sessionClosed(at = Date.now()) {
    if (this.sessionDeadline !== null) return
    this.sessionDeadline = at + DEVICE_SESSION_LOCAL_GRACE_MS
  }

  /**
   * Saves the work in progress of runs that had a tool call since their last
   * checkpoint, or none for `CHECKPOINT_EVERY_MS`, through `save`. The
   * daemon calls it from its local timer while the device session is open;
   * a tree that did not change since the last checkpoint is not sent, so an
   * idle run makes no request. A failed save is tried again on the next call.
   */
  async saveCheckpoints(
    save: NonNullable<SupervisorDeps["saveCheckpoint"]>,
    now = Date.now(),
  ) {
    for (const [runId, run] of this.active) {
      const entry = this.deps.journal.get(runId)
      if (!entry?.worktree || !entry.baseCommit || run.checkpointing) continue
      if (run.prelaunch || run.sessionEnded || run.forcedStop || run.cancelRequested) continue
      const since = run.lastCheckpointAt ?? run.lastProgressAt
      if (!run.checkpointDue && now - since < CHECKPOINT_EVERY_MS) continue
      await this.saveCheckpoint(runId, run, save, now)
    }
  }

  private async saveCheckpoint(runId: string, run: ActiveRun,
    save: SupervisorDeps["saveCheckpoint"], now: number, force = false) {
    // A periodic save may already be uploading an older tree. Its upload must
    // finish before the terminal one, so it cannot overwrite the final state.
    if (run.checkpointing) await run.checkpointing
    const entry = this.deps.journal.get(runId)
    if (!entry?.worktree || !entry.baseCommit || run.forcedStop || run.cancelRequested || this.stopping) return
    // The neutral scratch checkout is never a review or recovery source.
    if (hasThreadSiblings(entry.assignment) && !entry.assignment.remoteUrl) return
    // A standalone report still needs the final tree when uploads are disabled.
    if (!save && !entry.turnBaseTree) return
    const { worktree, baseCommit } = entry
    const pending = (async () => {
      try {
        const taken = await takeCheckpoint({
          repoPath: run.repoPath,
          worktree,
          baseCommit,
          turnBaseTree: force && entry.assignment.issueId === null ? entry.turnBaseTree : undefined,
          // A terminal upload also refreshes an unchanged/empty snapshot. A
          // much older identical tree would fail the server's freshness gate.
          lastTree: force ? undefined : run.lastCheckpointTree,
          lastHead: force ? undefined : run.lastCheckpointHead,
          repoId: entry.assignment.repoId,
        })
        if (run.forcedStop || run.cancelRequested || this.stopping) return
        if (taken?.turnFiles) run.turnFiles = taken.turnFiles
        const checkpoint = taken?.checkpoint
        const masker = this.maskers.get(runId)
        const receipt = checkpoint && await save?.(runId, masker ? masker.checkpoint(checkpoint) : checkpoint)
        // Drive changes go up with each checkpoint; a refusal never fails the checkpoint.
        if (!force && checkpoint && run.drive && !await run.drive.push()) this.deps.log.warn({ run_id: runId }, "Drive sync incomplete at checkpoint")
        if (taken) { run.lastCheckpointTree = taken.tree; run.lastCheckpointHead = taken.head }
        run.checkpointDue = false
        run.lastCheckpointAt = now
        return { ready: Boolean(checkpoint && !checkpoint.unavailableReason), receipt }
      } catch (error) {
        this.deps.log.warn({ run_id: runId, err: this.logError(runId, error) }, "checkpoint failed")
      }
    })()
    run.checkpointing = pending
    try { return await pending }
    finally { if (run.checkpointing === pending) run.checkpointing = undefined }
  }

  private async saveTerminalCheckpoint(runId: string, run: ActiveRun, finishingComplete = false): Promise<Pick<NonNullable<HandoffReport['safePoint']>, 'checkpoint' | 'checkpointTakenAt'>> {
    // Even an older uploaded snapshot cannot stand in for this final tree.
    // The server may continue an unavailable one only in its original worktree.
    run.safePoint = undefined
    const result = await this.saveCheckpoint(runId, run, this.deps.saveCheckpoint, Date.now(), true)
    const entry = this.deps.journal.get(runId)
    const siblings = entry && hasThreadSiblings(entry.assignment)
    if (siblings && entry.worktree && !this.stopping && !run.forcedStop && !run.cancelRequested) {
      const changes = await threadRepositoryChanges(this.deps, entry.assignment, entry.worktree,
        this.stopController.signal, entry.repositoryTurnBases ?? {})
      run.turnFiles = changes.files
      run.unavailableRepositories = changes.unavailable
    }
    const receipt = runCheckpointReceiptFor(runId).safeParse(result?.receipt).data
    // The final Drive changes, whatever the worktree's checkpoint did.
    if (!this.stopping && run.drive && !await run.drive.push()) this.deps.log.warn({ run_id: runId }, "Drive sync incomplete at finish")
    // A primary review receipt cannot certify recovery of its siblings.
    const checkpoint = !siblings && result?.ready && receipt
      ? { checkpoint: 'ready' as const, checkpointTakenAt: receipt.takenAt }
      : { checkpoint: 'unavailable' as const }
    // The synthetic cancelled/error exits used to detach a stuck adapter
    // cannot establish that the native process stopped writing its workspace.
    if (finishingComplete && (run.sessionExited || run.sessionIdle) && !this.stopping)
      // Native exit or clean idle turn settlement precedes the final upload.
      // Its server acknowledgement establishes that order even across clock skew.
      run.safePoint = {
        session: run.sessionExited ? 'exited' : 'idle',
        observedAt: receipt?.takenAt ?? new Date().toISOString(),
        ...checkpoint,
      }
    return checkpoint
  }

  /** Local lease and watchdog pass; the daemon calls it from its local timer (no request). */
  check(now = Date.now()) {
    const stallMs = this.deps.stallMs ?? DEFAULT_STALL_MS
    for (const [runId, run] of this.active) {
      if (run.forcedStop) continue
      const lease = this.leaseExpiry(runId)
      if (lease !== undefined && now > lease) {
        this.forceStop(runId, run, "device_lost")
      } else if (now - run.lastProgressAt > stallMs && !waitingForInput(run)) {
        this.forceStop(runId, run, "timeout")
      }
    }
  }

  private forceStop(runId: string, run: ActiveRun, reason: StopReason) {
    this.deps.log.warn({ run_id: runId, stop_reason: reason }, "stopping run")
    run.forcedStop = reason
    this.requestCancel(runId, run)
  }

  private closeMailbox(run: ActiveRun): Promise<void> {
    if (run.mailboxPreparing === undefined) return Promise.resolve()
    if (run.mailboxClosing === undefined) {
      // Own even a late handoff, and publish the drain before abort can re-enter.
      run.mailboxClosing = run.mailboxPreparing.then(mailbox => mailbox?.close(), () => undefined)
      run.mailboxAbort?.abort()
    }
    return run.mailboxClosing
  }

  private closePrepared(run: ActiveRun): Promise<void> {
    if (!run.sessionPreparing) return Promise.resolve()
    if (!run.preparedClosing) run.preparedClosing = run.sessionPreparing.then(value => value.cancel(), () => undefined)
    run.prewarmAbort?.abort()
    // Preparation may still be joining the mailbox. Abort that dependency
    // before draining it; the mailbox finalizer still owns its close result.
    run.mailboxAbort?.abort()
    return run.preparedClosing
  }

  /** Asks the session to stop; detaches it if it does not within the grace. */
  private requestCancel(runId: string, run: ActiveRun): Promise<void> {
    run.cancelRequested = true
    // Read-ahead Git has its own lifetime and stops immediately, without
    // borrowing the native session's cancellation grace.
    run.repositoryPreparing?.abort.abort()
    run.prewarmAbort?.abort()
    run.toolApproval?.revoke()
    // Fence new calls and abort outstanding transport immediately; do not
    // leave a mailbox usable during the CLI's cancellation grace period.
    void this.closeMailbox(run).catch(() => this.deps.log.warn('Run mailbox shutdown failed'))
    if (run.sessionEnded || run.prelaunch) {
      clearTimeout(run.cancelTimer)
      run.abort.abort()
    } else if (!run.cancelTimer) {
      run.cancelTimer = setTimeout(
        () => run.abort.abort(),
        this.deps.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
      )
      run.cancelTimer.unref()
    }
    return Promise.resolve(run.session?.cancel()).catch((error: unknown) => {
      this.deps.log.warn({ run_id: runId, err: this.logError(runId, error) }, "session cancel failed")
    })
  }

  list(): RunSummary[] {
    return this.deps.journal.all().map((entry) => this.summary(entry))
  }

  get(runId: string): RunSummary {
    const entry = this.deps.journal.get(runId)
    if (!entry) throw new RunNotFoundError(runId)
    return this.summary(entry)
  }

  /**
   * Removes the worktree and branches of an ended run when it, and every run
   * sharing its worktree, ended without a reason to keep them and left
   * nothing behind (see `WorktreeManager.discardIfEmpty`). `cancelledRunId`
   * is a run the server cancelled although its daemon had parked it on a
   * question. A run that never got a worktree only loses its branch.
   */
  async discardIfEmpty(
    runId: string,
    cancelledRunId?: string,
  ): Promise<boolean> {
    const entry = this.deps.journal.get(runId)
    if (!entry) return false
    const worktree = entry.worktree
    const group = worktree
      ? this.deps.journal.all().filter((e) => e.worktree === worktree)
      : [entry]
    const discardable = group.every((e) => {
      if (!isTerminalRunState(e.state)) return false
      // Even an empty checkout is the Thread's resume target. Cancelling
      // one turn does not retire the Thread or its native session directory.
      if (e.assignment.issueId === null || e.assignment.projectEnvironment?.threadScoped) return false
      if (e.sessionId && isClaudeGoalControl(e.assignment.harness, e.assignment.followUpControl)) return false
      if (e.assignment.runId === cancelledRunId) return true
      if (e.waitingQuestionId) return false
      // A verified hand-in is under review; its work is published.
      if (e.state === "succeeded") return false
      if (e.assignment.preserveQuestionWorktree && e.stopReason === "blocked") return false
      return !e.stopReason || !KEEP_WORKTREE.includes(e.stopReason)
    })
    if (!discardable) return false
    let repo: DeviceRepo
    try { repo = this.deps.repository(entry.assignment) } catch { return false }
    return this.discard(
      group.map((e) => e.assignment.runId),
      worktree,
      repo.path,
      runId,
    )
  }

  /**
   * A run branch the journal knows nothing about (an earlier data dir, a
   * crash before the journal was written): removed when it is empty.
   */
  async discardOrphan(
    runId: string,
    worktree: string | null,
    repoPath: string,
  ): Promise<boolean> {
    if (this.deps.journal.get(runId)) return false
    return this.discard([runId], worktree, repoPath, runId)
  }

  private async discard(
    runIds: string[],
    worktree: string | null,
    repoPath: string,
    logRunId: string,
  ): Promise<boolean> {
    try {
      const removed = await this.deps.worktrees.discardIfEmpty(
        runIds,
        worktree,
        repoPath,
      )
      if (removed)
        this.deps.log.info(
          { run_id: logRunId },
          "removed the empty worktree and branches",
        )
      return removed
    } catch (err) {
      this.deps.log.warn({ run_id: logRunId, err: this.logError(logRunId, err) }, "could not clean up")
      return false
    }
  }

  activeRunIds(): string[] {
    return [...this.active.keys()]
  }

  /** Computer operations require a live run and a current local lease. */
  computerRunAllowed(runId: string): boolean {
    const run = this.active.get(runId)
    const lease = this.leaseExpiry(runId)
    return !this.stopping && Boolean(run && !run.cancelRequested && lease !== undefined && lease > Date.now())
  }

  /**
   * Starts a claimed run. Its remote is validated before any worktree or
   * process exists; repositories need no device registration.
   */
  start(assignment: RunAssignment): RunSummary {
    // The run id names the worktree, the branch and the outbox file; one
    // that could leave those dirs is refused before anything touches disk.
    // The caller reports it to the server (it has no outbox to go through).
    if (!isSafeId(assignment.runId)) {
      throw new InvalidIdError(
        `Refusing run id ${JSON.stringify(assignment.runId)}: only letters, digits, "_" and "-" (1-64 characters)`,
        { runId: assignment.runId },
      )
    }
    const existing = this.deps.journal.get(assignment.runId)
    if (existing) return this.summary(existing)
    // 4e3: mask the task's injected secrets (names from the server, values from taskEnv) before upload.
    const masker = createAssignmentMasker(assignment)
    if (masker) this.maskers.set(assignment.runId, masker)
    let repo: DeviceRepo
    try { repo = this.deps.repository(assignment) } catch (error) {
      this.refuse(assignment, new InvalidRepositoryError(error instanceof Error ? error.message : undefined))
    }
    if (!this.deps.adapters.has(assignment.harness)) {
      this.refuse(assignment, new HarnessNotSupportedError(assignment.harness))
    }
    this.deps.journal.put({
      assignment,
      state: "queued",
      sessionId: null,
      worktree: null,
      lastSeq: 0,
      error: null,
      updatedAt: new Date().toISOString(),
    })
    if (assignment.computer) {
      const task = assignment.prompt.split('\n')[0].replace(/^#\s*/, '').trim().slice(0, 200) || 'Task'
      this.emit(assignment.runId, { type: 'data-computer', data: { botId: assignment.computer.botId, runId: assignment.runId, task, state: 'working' } })
    }
    if (assignment.leaseExpiresAt)
      this.leases.set(assignment.runId, Date.parse(assignment.leaseExpiresAt))
    this.launch(assignment.runId, repo, true)
    return this.get(assignment.runId)
  }

  /** A claimed run this daemon cannot take: failed, with one completion. */
  private refuse(assignment: RunAssignment, error: DaemonError): never {
    this.flushMasker(assignment.runId)
    this.push(assignment.runId, {
      kind: "run",
      patch: { state: "failed", error: error.message, stopReason: "error" },
    })
    this.push(assignment.runId, {
      kind: "complete",
      completion: { stopReason: "error", report: baseReport(error.message), failureDetails: captureRunFailure(error, { runId: assignment.runId, appVersion: DAEMON_VERSION, sensitiveText: sensitiveRunInput(assignment) }) },
    })
    this.disposeMasker(assignment.runId)
    throw error
  }

  /** The server refused this run's completion for good (outbox 4xx). */
  markUndeliverable(runId: string, error: unknown) {
    if (!this.deps.journal.get(runId)) return
    const message = error instanceof Error ? error.message : String(error)
    this.deps.journal.update(runId, {
      error: `The server refused this run's completion: ${message}`,
    })
  }

  /** Picks up every non-terminal run from the journal after a restart. */
  async resumeAll(receiptedOnly=false) {
    const entries=this.deps.journal.active().sort((a,b)=>Number(Boolean(a.assignment.skillReceipt))-Number(Boolean(b.assignment.skillReceipt)))
    for (const entry of entries) {
      if (this.stopping) return
      if (receiptedOnly && !this.blockedSkillResumes.has(entry.assignment.runId)) continue
      if (this.active.has(entry.assignment.runId)) continue
      // A crash between the outbox append and the journal write leaves the
      // outbox one chunk ahead; continue after it so seqs neither repeat nor gap.
      const outboxSeq = this.deps.outbox.lastChunkSeq(entry.assignment.runId)
      if (outboxSeq > entry.lastSeq)
        this.deps.journal.update(entry.assignment.runId, { lastSeq: outboxSeq })
      if (entry.assignment.codexGoal) {
        // The native activation may have run before its session ID was
        // recorded. Only explicit Goal recovery can reconcile that window.
        this.finish(entry.assignment.runId, 'blocked', 'The Goal stopped when the daemon restarted.')
        continue
      }
      let repo: DeviceRepo
      try { repo = this.deps.repository(entry.assignment) } catch {
        this.finish(entry.assignment.runId, 'error', 'Repository unavailable; dispatch a new thread with a repository URL.')
        continue
      }
      if (entry.taskSecretsWithheld && !entry.assignment.taskSecrets && !entry.assignment.taskEnv) {
        this.finish(entry.assignment.runId, 'blocked', 'task_secret_unavailable')
        continue
      }
      // Preserve the reconciliation path for a publication interrupted mid-flight.
      if (entry.assignment.skillReceipt && entry.state === 'finishing') {
        this.deps.journal.update(entry.assignment.runId, { error: 'Skill resume blocked: interrupted finishing requires explicit reconciliation.' })
        continue
      }
      if (entry.assignment.requireSessionResume && entry.questionResumeState === 'starting') {
        this.finish(entry.assignment.runId, 'error', 'Question continuation delivery is uncertain after interruption. Explicit recovery is required.')
        continue
      }
      if (entry.assignment.localCli) {
        this.finish(entry.assignment.runId, 'error', 'The device stopped during this turn. Continue in the original thread.')
        continue
      }
      // Revalidating a Skill refreshes its lease, never the model credential.
      if (entry.credentialWithheld && !entry.assignment.modelCredential) {
        this.finish(entry.assignment.runId, 'error', 'The model credential was cleared when the daemon stopped. Retry the thread.')
        continue
      }
      if (entry.assignment.skillReceipt) {
        try {
          if (!this.deps.revalidateSkillAssignment) throw new Error('Current Skill source check unavailable')
          const current=await this.deps.revalidateSkillAssignment(entry.assignment)
          if (this.stopping) return
          const latest=this.deps.journal.get(entry.assignment.runId)
          if (!latest||isTerminalRunState(latest.state)||this.active.has(entry.assignment.runId)) {
            this.blockedSkillResumes.delete(entry.assignment.runId)
            continue
          }
          if (latest.state!==entry.state||latest.sessionId!==entry.sessionId||latest.worktree!==entry.worktree||latest.assignment.skillReceipt?.id!==entry.assignment.skillReceipt.id)
            throw new Error('Local Skill resume fence changed')
          this.leases.set(entry.assignment.runId,Date.parse(verifySkillResume(entry.assignment,current)))
          this.deps.journal.update(entry.assignment.runId,{error:null})
          this.blockedSkillResumes.delete(entry.assignment.runId)
          this.launch(entry.assignment.runId,repo)
        } catch {
          const latest=this.deps.journal.get(entry.assignment.runId)
          if (!latest||isTerminalRunState(latest.state)) {this.blockedSkillResumes.delete(entry.assignment.runId);continue}
          this.leases.delete(entry.assignment.runId)
          this.blockedSkillResumes.add(entry.assignment.runId)
          this.deps.journal.update(entry.assignment.runId,{error:'Skill resume blocked: current online source, authorization and lease required.'})
        }
        continue
      }
      // Held again while the session lasts: it must open within the local
      // grace (sessionClosed at startup), and its first read delivers the
      // stop for a run the server took back meanwhile.
      if (entry.assignment.leaseExpiresAt)
        this.leases.set(entry.assignment.runId, Number.POSITIVE_INFINITY)
      this.launch(entry.assignment.runId, repo)
    }
  }

  /** Notify an existing authorized session; never start or resume a task. */
  async notifyMailbox(runId: string, messageIds: readonly string[]) {
    const run = this.active.get(runId)
    if (!run?.session || !run.mailbox || !run.toolApproval || !run.mailbox.tools.some(tool => tool.name === 'mailbox_inbox'))
      throw new RunNotFoundError(runId)
    const state = this.deps.journal.get(runId)?.state
    if (state !== 'running' && state !== 'waiting_input') throw new RunNotFoundError(runId)
    const check = () => assertMailboxRunAuthority({ held: this.active.get(runId) === run,
      state: this.deps.journal.get(runId)?.state,
      stopped: this.stopping || run.cancelRequested || run.abort.signal.aborted,
      lease: this.leaseExpiry(runId) })
    check()
    // This fixed notice grants no action authority. Avoid waiting on a human
    // control handback here, which would block the same poll's stop channel.
    // Reading the inbox and every subsequent tool still use their live gate.
    if (run.toolApproval.revoked) throw new Error('Run mailbox unavailable')
    check()
    await this.send(runId, mailboxNoticeText(runId, messageIds))
  }

  private chatFileSource(run: ActiveRun, assignment?: RunAssignment) {
    const { adapterStateDir, downloadChatFile } = this.deps
    if (assignment && downloadChatFile) return { adapterStateDir, runId: assignment.runId,
      download: (id: string) => downloadChatFile(assignment, id, run.abort.signal) }
  }

  /** Late or repeated answers must never become a new user message. */
  answer(runId: string, answer: NativeAnswer): boolean {
    const run = this.active.get(runId)
    if (!run?.session || this.stopping || run.cancelRequested || run.sessionEnded || run.toolApproval?.revoked ||
      run.abort.signal.aborted || (this.leaseExpiry(runId) ?? Infinity) <= Date.now()) return false
    return run.inputs.get(answer.requestId)?.reply(answer) ?? false
  }

  async send(runId: string, text: string, options?: import("../adapters/types").SendOptions) {
    const run = this.active.get(runId)
    const adapter = this.adapterFor(runId)
    if (!run?.session) throw new RunNotFoundError(runId)
    const mode = options?.mode
    if (mode === "steer" && adapter.harness !== "codex") throw new Error("Active turn steering unavailable")
    if (!adapter.capabilities.supportsInterject) {
      throw new Error(
        `Harness "${adapter.harness}" cannot take messages mid-run`,
      )
    }
    // The agent's answer to this goes in a new message, after the person's.
    if (this.openMessages.has(runId)) this.cutMessages.add(runId)
    const prompt = splitChatFiles(text)
    const message = prompt.files.length
      ? (await materializeChatFiles([prompt], this.chatFileSource(run, this.deps.journal.get(runId)?.assignment)))[0]!
      : text
    await run.session.send(message, options)
  }

  async compact(runId: string, instructions?: string) {
    const run = this.active.get(runId)
    if (!run?.session) throw new RunNotFoundError(runId)
    if (typeof run.session.compact !== "function") {
      throw new Error(`Harness "${this.adapterFor(runId).harness}" does not support compaction`)
    }
    if (this.openMessages.has(runId)) this.cutMessages.add(runId)
    await run.session.compact(instructions)
  }

  async pauseGoal(runId: string, goalId: string) {
    const run = this.active.get(runId)
    if (!run?.session?.pauseGoal || run.cancelRequested) throw new RunNotFoundError(runId)
    await run.session.pauseGoal(goalId)
  }

  async cancel(runId: string): Promise<RunSummary> {
    const entry = this.deps.journal.get(runId)
    if (!entry) throw new RunNotFoundError(runId)
    const run = this.active.get(runId)
    if (run) {
      await this.requestCancel(runId, run)
      await run.done
    } else if (!isTerminalRunState(entry.state)) {
      this.finish(runId, "cancelled")
    }
    return this.get(runId)
  }

  /**
   * Stops consuming sessions without ending runs; they resume on next boot.
   * Never waits on an adapter longer than the grace period.
   */
  async stop() {
    this.stopping = true
    this.stopController.abort()
    const runs = [...this.active.values()]
    for (const run of runs) {
      run.toolApproval?.revoke()
      clearTimeout(run.cancelTimer)
      run.abort.abort()
    }
    let timer: NodeJS.Timeout | undefined
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(
        resolve,
        this.deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
      )
    })
    await Promise.race([Promise.all([
      this.localSessions.stop(),
      this.deps.closeHostedIdleSessions?.(),
      ...runs.map((run) => run.done),
    ]), grace])
    clearTimeout(timer)
  }

  /** Closes all kept-warm idle sessions (e.g. before sandbox park/pause or workspace close). */
  async closeIdleSessions() {
    await Promise.all([
      this.localSessions.closeIdle(),
      this.deps.closeHostedIdleSessions?.(),
    ])
  }

  /** Resolves when every active run has reached a terminal state (tests). */
  async idle() {
    while (this.active.size > 0) {
      await Promise.all([...this.active.values()].map((run) => run.done))
    }
  }

  private adapterFor(runId: string): AgentAdapter {
    const entry = this.deps.journal.get(runId)
    if (!entry) throw new RunNotFoundError(runId)
    return this.deps.adapters.get(entry.assignment.harness) as AgentAdapter
  }

  /**
   * Adds message boundaries around `chunk` (see the header), then appends
   * it to the run's stream.
   */
  private emit(runId: string, chunk: RunChunk) {
    this.active.get(runId)?.runtimeTiming?.chunk(chunk)
    if (
      chunk.type.startsWith("data-") &&
      "transient" in chunk &&
      chunk.transient
    )
      return this.append(runId, chunk)
    const open = this.openParts.get(runId) ?? new Set<string>()
    this.openParts.set(runId, open)
    if (this.cutMessages.has(runId) && open.size === 0) this.endMessage(runId)
    trackParts(open, chunk)
    if (chunk.type === "start") {
      this.endMessage(runId)
      this.openMessages.add(runId)
    } else if (chunk.type === "finish") {
      if (!this.openMessages.has(runId)) return
      this.openMessages.delete(runId)
      this.cutMessages.delete(runId)
      open.clear()
    } else if (!this.openMessages.has(runId)) {
      this.append(runId, { type: "start", messageId: randomUUID() })
      this.openMessages.add(runId)
    }
    this.append(runId, chunk)
  }

  private emitPlanCards(
    runId: string,
    report: HandoffReport,
    planning: boolean,
  ) {
    for (const chunk of planCardChunks(report, planning)) this.emit(runId, chunk)
  }

  /** Closes the run's message in progress, if any. */
  private endMessage(runId: string, runtimeTiming?: RunRuntimeTiming) {
    this.cutMessages.delete(runId)
    this.openParts.get(runId)?.clear()
    if (this.openMessages.delete(runId)) this.append(runId, { type: "finish", ...(runtimeTiming ? { messageMetadata: { mikkaRuntimeTiming: runtimeTiming } } : {}) })
  }

  /** Outbox first, then the journal: see `resumeAll` for the reconcile. Masked first when the run has secrets. */
  private append(runId: string, chunk: RunChunk) {
    const masker = this.maskers.get(runId)
    for (const out of masker ? masker.chunk(chunk) : [chunk]) {
      const seq = (this.deps.journal.get(runId)?.lastSeq ?? 0) + 1
      this.deps.outbox.push(runId, { kind: "chunk", seq, chunk: out })
      this.deps.journal.update(runId, { lastSeq: seq })
    }
  }

  /** Every run patch and completion goes through here: masked before it is written to the outbox. */
  private push(runId: string, item: Exclude<OutboxItem, { kind: "chunk" }>) {
    const masker = this.maskers.get(runId)
    this.deps.outbox.push(runId, masker ? masker.deep(item) : item)
  }

  /** Releases any held-back text, masked, as chunks (before the run's terminal items). */
  private flushMasker(runId: string) {
    for (const chunk of this.maskers.get(runId)?.flush() ?? []) {
      const seq = (this.deps.journal.get(runId)?.lastSeq ?? 0) + 1
      this.deps.outbox.push(runId, { kind: "chunk", seq, chunk })
      this.deps.journal.update(runId, { lastSeq: seq })
    }
  }

  /** Forgets the run's secret values once its last item is in the outbox. */
  private disposeMasker(runId: string) {
    this.maskers.get(runId)?.dispose()
    this.maskers.delete(runId)
  }

  private addCredential(runId: string, name: string, value: string) {
    const masker = this.maskers.get(runId)
    if (masker) masker.add([{ name, value }])
    else {
      const created = createRunMasker([{ name, value }])
      if (created) this.maskers.set(runId, created)
    }
  }

  private logError(runId: string, error: unknown) {
    return redactRunLogError(this.maskers.get(runId), error)
  }

  /**
   * The only way into a terminal state: the terminal patch, then exactly one
   * completion for the server.
   */
  private finish(
    runId: string,
    stopReason: StopReason,
    error?: string,
    report?: HandoffReport,
    failureDetails?: RunFailure,
  ) {
    const active = this.active.get(runId)
    active?.toolApproval?.revoke()
    const recorded = finishRun({
      runId,
      entry: this.deps.journal.get(runId),
      active,
      closeOutput: (report, planning) => {
        this.emitPlanCards(runId, report, planning)
        this.endMessage(runId, active?.runtimeTiming?.finish())
        this.flushMasker(runId)
        this.openParts.delete(runId)
      },
      setState: (state, extra) => this.setState(runId, state, extra),
      complete: (completion) => this.push(runId, { kind: "complete", completion }),
    }, stopReason, error, report, failureDetails)
    this.disposeMasker(runId)
    if (active) void this.closeMailbox(active).catch(() => this.deps.log.warn('Run mailbox shutdown failed'))
    this.leases.delete(runId)
    // A finished turn keeps no credential on the machine (decision 2026-10-31-2225);
    // a resumed session writes its own again, and an idle persistent session cleans
    // up when LocalTurns closes.
    if (active?.safePoint?.session !== 'not_started' && !active?.sessionIdle) {
      try { removeRunCredentials(this.deps.adapterStateDir, runId) }
      catch (err) { this.deps.log.warn({ run_id: runId, err }, "run credential cleanup failed") }
    }
    return recorded
  }

  /**
   * Runs one start-up stage and records it as a stored `data-run-stage`
   * chunk with its duration, ok or not, so a run that fails while starting
   * shows which stage it reached. The stage's own result or error passes
   * through unchanged.
   */
  private async stage<T>(runId: string, stage: RunStage, work: (onRepositoryTiming?: RepositoryTimingObserver) => Promise<T>, reportAfter?: Promise<unknown>, prepared?: PreparedAgentStart): Promise<T> {
    const started = performance.now()
    const attributes = { "mikka.run.id_hash": runIdHash(runId), "mikka.harness": this.deps.journal.get(runId)?.assignment.harness }
    let startupTiming: DaemonStartupTiming | undefined
    let repositoryTiming: RepositoryGitTiming | undefined
    const onRepositoryTiming: RepositoryTimingObserver | undefined = stage === 'repository' && this.active.get(runId)?.runtimeTiming
      ? timing => { if (timing.runIdHash === attributes['mikka.run.id_hash'] && timing.harness === attributes['mikka.harness']) repositoryTiming = timing }
      : undefined
    const preparationTiming = () => {
      const timing = this.active.get(runId)?.runtimeTiming && prepared?.preparationTiming
      return timing?.runIdHash === attributes['mikka.run.id_hash'] && timing.harness === attributes['mikka.harness'] ? timing : undefined
    }
    try {
      const value = await daemonTracer.span(stage === "agent_start" ? "daemon.adapter.start" : `daemon.run.${stage}`, attributes, () => work(onRepositoryTiming),
        this.active.get(runId)?.runtimeTiming ? { onStartupTiming: timing => { startupTiming = timing } } : undefined)
      const elapsed = performance.now() - started
      // Repository reads can finish before policy. Preserve their actual
      // duration, but produce no speculative stage/user message before it.
      if (reportAfter) await reportAfter
      if (stage === "agent_start") this.active.get(runId)?.runtimeTiming?.executing()
      this.emit(runId, runStageChunk(stage, elapsed, true, startupTiming, preparationTiming(), repositoryTiming))
      return value
    } catch (error) {
      const elapsed = performance.now() - started
      if (reportAfter) await reportAfter
      this.emit(runId, runStageChunk(stage, elapsed, false, startupTiming, preparationTiming(), repositoryTiming))
      throw error
    }
  }

  private setState(
    runId: string,
    state: RunState,
    extra: SessionEvidence & {
      sessionId?: string
      worktree?: string
      error?: string
      stopReason?: StopReason
      waitingQuestionId?: string
    } = {},
    input?: Pick<RunPatch, 'inputRequest' | 'inputResolved'>,
  ) {
    // Asynchronous requests and concurrent questions need a patch even if
    // the run did not transition. Avoid duplicate state chunks in that case.
    const current = input && this.deps.journal.get(runId)
    if (current?.state === state) {
      this.push(runId, { kind: 'run', patch: { state, sessionId: current.sessionId, ...input } })
      return
    }
    if (extra.error !== undefined) extra = { ...extra, error: this.maskers.get(runId)?.text(extra.error) ?? extra.error }
    const entry = this.deps.journal.update(runId, { state, ...extra })
    this.emit(runId, runStateChunk(state, extra.error, extra.stopReason))
    this.push(runId, {
      kind: "run",
      patch: {
        state,
        sessionId: entry.sessionId,
        worktree: entry.worktree,
        error: entry.error,
        ...input,
        ...(extra.stopReason ? { stopReason: extra.stopReason } : {}),
      },
    })
  }

  /** One minute for preparation and upload; cancellation drains before the terminal event. */
  private async flushCaptures(runId: string, signal: AbortSignal): Promise<boolean> {
    if (!this.deps.captures) return true
    const deadline = new AbortController()
    const finishing = AbortSignal.any([signal, deadline.signal])
    const timer = setTimeout(() => deadline.abort(new Error('Capture finalization deadline exceeded')), 60_000)
    try {
      await this.deps.captures.flush(runId, false, finishing)
      finishing.throwIfAborted()
      return true
    } catch (error) {
      if (signal.aborted) return false
      throw error
    } finally { clearTimeout(timer) }
  }

  /** Only the local lease and pushed stop state govern host finishing work. */
  private assertFinishingRunLive(runId: string, signal: AbortSignal) {
    const run = this.active.get(runId)
    const lease = this.leaseExpiry(runId)
    if (run && !run.forcedStop && lease !== undefined && lease <= Date.now())
      this.forceStop(runId, run, "device_lost")
    signal.throwIfAborted()
  }

  /**
   * Where a fresh worktree starts: the issue's branch on the remote when
   * the run pushes there (ADR 0024), so it builds on what earlier runs and
   * people pushed; the base branch when that branch is not there yet or
   * cannot be fetched.
   */
  private async startPoint(
    runId: string,
    repo: DeviceRepo,
    assignment: RunAssignment,
  ): Promise<string> {
    // Factory checks and benchmark replays use an immutable commit, never a
    // remote branch named after that SHA or a later issue-branch head.
    const fixed = fixedCandidateSha(assignment) ?? assignment.benchmark?.sourceCommit
    if (fixed) {
      if (!/^[a-f0-9]{40}$/.test(fixed) || !await hasCommit(repo.path, fixed))
        throw new Error("Fixed execution commit is unavailable in the repository cache")
      return fixed
    }
    // Taking over a run from another machine: start where it started.
    const resume = assignment.resumeFrom?.baseCommit
    if (resume) {
      assertCheckpointFresh(assignment.resumeFrom!)
      if (await hasCommit(repo.path, resume)) return resume
      throw new CheckpointRecoveryError('Checkpoint base commit is unavailable. Restore the original worktree before retrying.')
    }
    const branch = assignment.pushBranch
    const base = await this.deps.baseRef(assignment)
    if (assignment.freshEnvironmentCheckout || !branch || !pushDecision(runPolicy(assignment.policy)).push) return base
    try {
      return await withRunGitCredentials(assignment, runPaths(this.deps.adapterStateDir, runId).privateDir,
        env => this.deps.worktrees.fetchBranch(
          repo.path,
          repo.push?.remote ?? "origin",
          branch,
          runId,
          env,
        ), this.active.get(runId)?.github?.env)
    } catch (error) {
      this.deps.log.info(
        { run_id: runId, branch, err: error },
        "issue branch not fetched; starting from the base branch",
      )
      return base
    }
  }

  private async drainRun(runId: string, run: ActiveRun) {
    let clean = true
    const failed = (message: string) => {
      clean = false
      this.deps.log.warn(message)
    }
    run.repositoryPreparing?.abort.abort()
    await Promise.all([
      run.repositoryPreparing?.done.catch(() => undefined),
      this.closePrepared(run).catch(() => failed('Native preparation cleanup failed')),
      run.prelaunch ? run.checkpointing : undefined,
    ])
    run.toolApproval?.revoke()
    try { await this.closeMailbox(run) }
    catch { failed('Run mailbox shutdown failed') }
    try { await run.removeEnvironmentRepositories?.() }
    catch { failed('Environment repository cleanup failed') }
    try { run.secretBridge?.close() }
    catch { failed('Secret bridge cleanup failed') }
    try { run.github?.close() }
    catch { failed('GitHub credential cleanup failed') }
    try {
      const idle = Boolean(run.sessionIdle && !this.stopping)
      await (idle
        ? run.workspaceControl?.release(false, { sessionIdle: true })
        : run.workspaceControl?.release(Boolean(run.sessionExited && !this.stopping)))
    }
    catch { failed('Workspace control cleanup failed') }
    if (run.prelaunch && run.cancelRequested) {
      try { removeRunCredentials(this.deps.adapterStateDir, runId) }
      catch { failed('Run credential cleanup failed') }
    }
    return clean
  }

  private finishPreparationStop(runId: string, run: ActiveRun) {
    // A negotiated cancellation is published by the finalizer after all
    // outstanding work (including a late mailbox handoff) has drained.
    if (!this.stopping && !run.prelaunch) this.finish(runId, run.forcedStop ?? 'cancelled')
  }

  private launch(runId: string, repo: DeviceRepo, initialClaim = false) {
    const assignment = this.deps.journal.get(runId)?.assignment
    const run: ActiveRun = {
      repoPath: repo.path,
      prelaunch: initialClaim && assignment?.issueId === null && assignment.threadId &&
        assignment.acceptsPrelaunchCancellation ? (this.deps.acquireWorkspaceControl ? 'initializing' : 'absent') : undefined,
      session: null,
      inputs: new Map(),
      cancelRequested: false,
      lastProgressAt: Date.now(),
      done: Promise.resolve(),
      abort: new AbortController(),
    }
    this.active.set(runId, run)
    if (this.active.size === 1) this.deps.runActivityChanged?.(true)
    const harness = assignment?.harness
    if (assignment && runDiagnosticsEnabled(assignment.taskEnv, this.deps.collectCliTiming))
      run.runtimeTiming = runRuntimeTimings.begin(runId, assignment.deviceId, assignment.harness)
    run.done = daemonTracer.span("daemon.run", { "mikka.run_id": runId, "mikka.run.id_hash": runIdHash(runId), "mikka.harness": harness }, span => {
      run.span = span
      return this.drive(runId, repo, run, initialClaim)
    }, { root: true, traceContext: assignment?.traceContext })
      .catch(async (error: unknown) => {
        run.repositoryPreparing?.refuseEffects(error)
        run.repositoryPreparing?.abort.abort()
        if (run.prelaunch && run.cancelRequested) return
        // A failed report/verify bypasses the normal final flush. Cancel and
        // drain earlier capture work before its terminal event closes uploads.
        // Start the independent drains together: native preparation can still
        // be waiting on its mailbox while the Git child is being reaped.
        await Promise.all([run.repositoryPreparing?.done.catch(() => undefined), this.closePrepared(run),
          Promise.resolve().then(() => this.deps.captures?.flush(runId, false,
            AbortSignal.abort(new Error('Capture finalization cancelled')))).catch(() => undefined),
        ])
        run.runtimeTiming?.finishing()
        const message = error instanceof Error ? error.message : String(error)
        this.deps.log.error({ run_id: runId, err: this.logError(runId, error) }, "run failed")
        if (this.stopping) return
        try {
          const providerFailure = run.cancelRequested ? undefined : startupProviderFailure(error)
          const checkpoint = await this.saveTerminalCheckpoint(runId, run)
          if (this.stopping || (run.prelaunch && run.cancelRequested)) return
          this.finish(runId,
            run.cancelRequested ? run.forcedStop ?? "cancelled" : providerFailure ? "provider_failure" : error instanceof CheckpointRecoveryError ? 'blocked' : "error",
            run.cancelRequested ? undefined : message,
            { ...baseReport(run.cancelRequested ? undefined : message), ...(providerFailure ? { providerFailure, providerCheckpoint: checkpoint.checkpoint } : {}) },
            captureRunFailure(error, { runId, appVersion: DAEMON_VERSION, sensitiveText: sensitiveRunInput(assignment) }),
          )
        } catch (finishError) {
          this.deps.log.error(
            { run_id: runId, err: this.logError(runId, finishError) },
            "could not record the run's end",
          )
        }
      })
      .finally(async () => {
        try {
          const clean = await this.drainRun(runId, run)
          const entry = this.deps.journal.get(runId)
          if (run.prelaunch && run.cancelRequested && !this.stopping && entry && !isTerminalRunState(entry.state)) {
            if (clean && !run.forcedStop && !run.session && run.sessionPreparing === undefined && !entry.sessionId &&
              (this.leaseExpiry(runId) ?? 0) > Date.now() && run.prelaunch !== 'initializing' &&
              (run.prelaunch === 'ready' ? entry.worktree && entry.baseCommit : !entry.worktree)) {
              run.safePoint = { session: 'not_started', workspace: run.prelaunch,
                checkpoint: 'unavailable', observedAt: new Date().toISOString() }
            }
            this.finish(runId, run.forcedStop ?? 'cancelled')
          }
        } finally {
          clearTimeout(run.cancelTimer); run.runtimeTiming?.close(); this.active.delete(runId)
          if (this.active.size === 0) this.deps.runActivityChanged?.(false)
          // Start draining all three telemetry queues before an idle cloud VM
          // can pause; the completed run never waits for the collector.
          void daemonTracer.flush()
        }
      })
  }

  private async drive(runId: string, repo: DeviceRepo, run: ActiveRun, initialClaim: boolean) {
    const log = this.deps.log.child({ run_id: runId }, { serializers: {
      err: error => this.logError(runId, error),
      stderr: value => typeof value === 'string' ? this.maskers.get(runId)?.text(value) ?? value : value,
    } })
    let entry = this.deps.journal.get(runId) as JournalEntry
    const { assignment } = entry
    if (!hasBlueprintWorker(assignment)) throw new Error('Native worker requires a matching Blueprint execution grant')
    if (!hasRequiredModelCredential(assignment)) throw new Error('Native worker requires a matching model gateway credential')
    const planTask = assignment.followUpControl?.kind === 'plan' ? assignment.followUpControl.task : undefined
    if (planTask && assignment.harness !== 'codex' && assignment.harness !== 'claude_code') {
      throw new Error('This harness does not support Plan mode')
    }
    if (this.deps.acquireWorkspaceControl) {
      const signal = AbortSignal.any([this.stopController.signal, run.abort.signal])
      try {
        run.workspaceControl = await this.deps.acquireWorkspaceControl(assignment, signal, () => {
          this.forceStop(runId, run, 'device_lost')
          run.abort.abort()
        })
      } catch (error) {
        if (run.prelaunch && signal.aborted && error instanceof WorkspaceWaitCancelledError) run.prelaunch = 'absent'
        throw error
      }
      if (!run.workspaceControl) throw new CodedError('terminal_control_unavailable')
      if (run.prelaunch) run.prelaunch = 'absent'
      signal.throwIfAborted()
    }
    if ((assignment.policySnapshotRequired || assignment.policySnapshot) && !this.deps.verifyRunPolicy) throw new Error('Run policy verification unavailable')
    // Claim already authorized this exact remote and, where needed, handed
    // over its GitHub credential. Only a new hosted task can read ahead: local
    // credential preparation, old claim helpers and every resume stay serial.
    const readAhead = initialClaim && this.deps.verifyRunPolicy && assignment.remoteUrl && !this.deps.prepareRunGitHub
      && !assignment.continuesRunId && !assignment.resumeSessionId && !assignment.resumeFrom
      && (!assignment.github || Boolean(assignment.github.token))
    const readAbort = readAhead ? new AbortController() : undefined
    const preparationSignal = AbortSignal.any([this.stopController.signal, run.abort.signal, ...(readAbort ? [readAbort.signal] : [])])
    const policyReady = Promise.resolve().then(async () => {
      await this.deps.verifyRunPolicy?.(assignment, preparationSignal)
      preparationSignal.throwIfAborted()
    })
    if (readAbort) {
      let allowEffects!: () => void, refuseEffects!: (reason: unknown) => void
      const entryReady = new Promise<void>((resolve, reject) => { allowEffects = resolve; refuseEffects = reject })
      const authorized = Promise.all([policyReady, entryReady])
      void authorized.catch(() => undefined)
      const done = this.stage(runId, 'repository', observer => this.deps.prepareRepository(assignment, preparationSignal, undefined, authorized, observer), authorized)
      run.repositoryPreparing = { abort: readAbort, done, allowEffects, refuseEffects }
      // Preserve the original rejection for the join without an unhandled
      // rejection while the independent policy transport is still pending.
      void done.catch(() => undefined)
    }
    await policyReady
    verifySkillAssignment(assignment)
    if (assignment.skillReceipt && (this.leaseExpiry(runId)??0)<=Date.now())
      throw new Error('Receipted Skill assignment requires a current server lease')
    if(assignment.skillReceipt?.artifact.registryId==='mikka-team') {
      if(!this.deps.revalidateSkillAssignment)throw new Error('Current team Skill authorization unavailable')
      const current=await this.deps.revalidateSkillAssignment(assignment)
      this.leases.set(runId,Date.parse(verifySkillResume(assignment,current)))
    }
    const adapter = this.adapterFor(runId)
    const goal = assignment.codexGoal
    const control = assignment.followUpControl
    const claudeGoal = isClaudeGoalControl(adapter.harness, control)
    if (claudeGoal && (!assignment.resumeSessionId || !assignment.continuesRunId || !adapter.capabilities.supportsResume ||
      entry.sessionId || assignment.subscriptionBinding || (assignment.modelCredential && this.deps.startCredential))) {
      throw new Error('Original Claude session is unavailable for Goal')
    }
    if (goal && (entry.sessionId || goal.priorUsage && !assignment.resumeSessionId || assignment.resumeSessionId && (!assignment.continuesRunId ||
      assignment.subscriptionBinding || (assignment.modelCredential && this.deps.startCredential)))) {
      throw new Error('The original Codex Goal session is unavailable')
    }
    if (
      assignment.requireSessionResume &&
      (!assignment.resumeSessionId ||
        !assignment.continuesRunId ||
        !adapter.capabilities.supportsResume ||
        !["claude_code", "codex"].includes(adapter.harness))
    )
      throw new Error(
        "Question continuation requires the original resumable session",
      )

    if (assignment.continuesRunId) {
      const source = this.deps.journal.get(assignment.continuesRunId)
      if (assignment.resumeSessionId && !source?.worktree) {
        if (goal) throw new Error('The original Codex Goal session is unavailable')
        if (claudeGoal) throw new Error('Original Claude session is unavailable for Goal')
      }
      if (assignment.projectEnvironment?.threadScoped && source &&
          (!source.assignment.projectEnvironment?.threadScoped || source.assignment.threadId !== assignment.threadId ||
            source.assignment.deviceId !== assignment.deviceId || source.assignment.remoteUrl !== assignment.remoteUrl))
        throw new Error('Thread repository continuation mismatch')
      if (source || !assignment.resumeFrom || assignment.resumeSessionId) checkThreadSource(assignment, source)
    }

    if (entry.state === "queued") {
      this.setState(runId, "preparing")
      entry = this.deps.journal.get(runId) as JournalEntry
    }
    // Preserve the original entry order, including Skill/session checks and
    // the preparing state, before any repository write or stored stage.
    run.repositoryPreparing?.allowEffects()

    const checkMailbox = () => {
      const lease = this.leaseExpiry(runId)
      const current = this.deps.journal.get(runId)
      assertMailboxRunAuthority({ held: this.active.get(runId) === run, state: current?.state, stopped: this.stopping || run.cancelRequested || run.abort.signal.aborted, lease })
    }
    const prepareGate = async (mailbox: RunMailbox | undefined, worktree?: string) => {
      if (run.toolApproval) return run.toolApproval
      const toolApproval = this.deps.prepareRunToolApproval && await daemonTracer.span("daemon.tool_approval", { "mikka.run.id_hash": runIdHash(runId), "mikka.harness": assignment.harness },
        () => this.deps.prepareRunToolApproval!(assignment, preparationSignal, checkMailbox, worktree))
      run.toolApproval = toolApproval
      run.mailbox = mailbox && toolApproval ? {
        tools: mailbox.tools,
        close: () => mailbox.close(),
        async request(body, signal) {
          if (!await toolApproval.checkLive()) throw new Error('Run tool approval unavailable')
          return mailbox.request(body, signal)
        },
      } : mailbox
      // Register before an adapter can attach its cancellation callback. Keep
      // a known local lease revocation before SIGTERM/SDK close races an exit.
      toolApproval?.onRevoke(() => {
        if (!this.stopping && this.active.get(runId) === run && !run.forcedStop
          && this.leases.has(runId) && toolApproval.revokeReason === 'device_lost') {
          this.forceStop(runId, run, 'device_lost')
        }
      })
      return toolApproval
    }
    if (assignment.mcp?.mailbox === true && this.deps.prepareRunMailbox) {
      const abort = run.mailboxAbort = new AbortController()
      const signal = AbortSignal.any([preparationSignal, abort.signal])
      // The authorized handshake does not use the checkout. Keep its tools
      // behind the existing join below, while clone/setup runs concurrently.
      run.mailboxPreparing = Promise.resolve()
        .then(() => this.deps.prepareRunMailbox!(assignment, signal, checkMailbox))
      // Clone may still be pending when the handshake fails. Its join keeps
      // the original rejection; observe it now without an unhandled rejection.
      void run.mailboxPreparing.catch(() => undefined)
    }
    run.github = await this.deps.prepareRunGitHub?.(assignment, preparationSignal,
      (name, value) => this.addCredential(runId, name, value))
    run.secretBridge = await startTaskSecretBridge({ current: () => assignment.taskSecrets, signal: run.abort.signal })
    const traceContext = daemonTracer.capture()
    // The opening protocol response can precede start() returning its session.
    // Read it again after the running patch. Later observations use the same outbox.
    const recordModel = (sessionId: string, model: string | null | undefined) => {
      const observedModel = model?.trim()
      if (!assignment.acceptsModelObservations || !observedModel || observedModel.length > 500 || !sessionId || run.session?.sessionId !== sessionId ||
        run.sessionEnded || run.observedModel === observedModel) return
      run.observedModel = observedModel
      this.push(runId, { kind: "run", patch: { state: "running", sessionId, observedModel } })
    }
    const startup = assignment.projectEnvironment?.startupRepositories
    const scope = assignment.projectEnvironment?.threadScoped ? assignment.threadId : undefined
    // Immutable checks and portable restores must not replace a thread's live primary.
    const threadId = scope && !assignment.portableTaskWorkspace && !assignment.projectEnvironment?.fromSnapshot &&
      !assignment.benchmark && !fixedCandidateSha(assignment) ? scope : undefined
    const startupDirectory = !startup?.length ? null : scope
      ? this.deps.worktrees.threadRoot(scope)
      : '.mikka-repositories-' + (assignment.projectEnvironment?.fromSnapshot ? assignment.projectEnvironment.id : randomUUID())
    const taskEnv = startupDirectory ? { ...assignment.taskEnv, ENVIRONMENT_REPOSITORIES: startupDirectory } : assignment.taskEnv
    const baseOptions = {
      traceContext,
      localCli: assignment.localCli,
      // The owner's own GitHub credential reaches every run that was sent one (decision 2026-11-02-1600).
      github: assignment.github && (assignment.github.token || assignment.mcp || run.github)
        ? { ...assignment.github, runToken: assignment.mcp?.token, issueId: assignment.issueId } : undefined,
      githubEnvironment: run.github?.env,
      onCredential: (name: string, value: string) => this.addCredential(runId, name, value),
      masker: () => this.maskers.get(runId),
      ...runMcpOptions(assignment.mcp, traceContext),
      runId,
      ...(goal ? { codexGoal: { id: goal.id, objective: goal.objective, tokenBudget: goal.tokenBudget, priorUsage: goal.priorUsage } } : {}),
      requireSessionResume: assignment.requireSessionResume,
      kind: assignment.kind,
      standaloneThread: assignment.issueId === null,
      planTask,
      // A read-only planner or report can still ask the person for context.
      nativeInput: (adapter.harness === 'codex' || adapter.harness === 'claude_code') &&
        !assignment.factoryCheck && !assignment.benchmark && assignment.kind !== 'acceptance',
      factoryCheck: assignment.factoryCheck,
      env: taskExecutionEnv(buildChildEnv({
        adapterAllow: adapter.envAllow,
        runId,
      }), { taskEnv, taskSecretEnv: run.secretBridge?.env }),
      taskEnv,
      taskSecretEnv: run.secretBridge?.env,
      log,
      networkAllow: repo.networkAllow,
      policy: assignment.policy,
      policyHash: assignment.policySnapshot?.payload.policyHash,
      skills: assignment.skills,
      skillReceipt: assignment.skillReceipt,
      profileSkills: assignment.profileSkills,
      repositorySkills: assignment.repositorySkills,
      onRuntimeModel: (sessionId: string, observedModel: string) => {
        recordModel(sessionId, observedModel)
        if (!assignment.skillReceipt) return
        const current = this.deps.journal.get(runId)
        if (!current?.runtime || isTerminalRunState(current.state) || current.sessionId !== sessionId ||
          current.skillMount?.sessionId !== sessionId || current.skillMount.receiptId !== assignment.skillReceipt?.id) return
        if (current.runtime.observedModel === observedModel && (!current.execution || current.execution.observedModel === observedModel)) return
        this.deps.journal.update(runId, { runtime: { ...current.runtime, observedModel },
          ...(current.execution ? { execution: { ...current.execution, observedModel } } : {}),
        })
      },
      fixture: assignment.fixture,
      model: assignment.model,
      effort: assignment.effort,
      ...(assignment.serviceTier ? { serviceTier: assignment.serviceTier } : {}),
      // In memory only: the adapter hands it to the run's CLI environment.
      modelCredential: assignment.modelCredential,
      subscriptionBinding: assignment.subscriptionBinding,
    }
    // A hosted spare can already spawn a CLI. Keep negotiated claims cold
    // until both checkout and mailbox have joined the ordinary start path.
    const prewarm = !run.prelaunch && !goal && !planTask &&
      !threadId && !startupDirectory && this.deps.prepareSubscription && assignment.harness === 'claude_code'
      && assignment.subscriptionBinding && assignment.subscriptionContext && assignment.modelCredential
      && !entry.sessionId && !entry.worktree && !assignment.continuesRunId && !assignment.resumeSessionId
      && !assignment.requireSessionResume && !assignment.resumeFrom
      && (!assignment.github || Boolean(assignment.github.token))
      && (!assignment.mcp || assignment.mcp.decisionCatalogue !== undefined)
      && (assignment.mcp?.mailbox !== true || assignment.mcp.mailboxCatalogue !== undefined)
    if (prewarm) {
      const abort = run.prewarmAbort = new AbortController()
      const signal = AbortSignal.any([preparationSignal, abort.signal])
      run.sessionPreparing = Promise.resolve().then(async () => {
        const mailbox = await run.mailboxPreparing
        signal.throwIfAborted(); checkMailbox()
        const toolApproval = await prepareGate(mailbox)
        signal.throwIfAborted(); checkMailbox()
        if (!toolApproval) throw Error('Run tool approval unavailable')
        return this.deps.prepareSubscription!(assignment, { ...baseOptions, cwd: this.deps.worktrees.pathFor(runId),
          mailbox: run.mailbox, toolApproval, prompt: assignment.prompt }, signal)
      })
      void run.sessionPreparing.catch(() => undefined)
    }
    if (this.stopping || run.cancelRequested) {
      run.repositoryPreparing?.abort.abort()
      await run.repositoryPreparing?.done.catch(() => undefined)
      this.finishPreparationStop(runId, run)
      return
    }
    await (run.repositoryPreparing?.done ?? this.stage(runId, "repository", observer => this.deps.prepareRepository(assignment, preparationSignal, run.github?.env, undefined, observer)))
    if (this.stopping || run.cancelRequested) {
      this.finishPreparationStop(runId, run)
      return
    }

    // A retry after a lost lease can arrive while the earlier attempt is
    // still stopping here; let it stop before working on in its worktree.
    const earlier = assignment.continuesRunId
      ? this.active.get(assignment.continuesRunId)
      : undefined
    if (!entry.worktree && earlier) await earlier.done
    if (this.stopping) return
    if (run.prelaunch && run.cancelRequested) return
    if (run.prelaunch) run.prelaunch = 'initializing'

    // A follow-up run continues the earlier run's worktree (ADR 0023);
    // otherwise one per run, reused when resuming after a restart.
    const previousTree = assignment.continuesRunId && !entry.worktree
      ? this.deps.journal.get(assignment.continuesRunId)?.worktree ??
        (assignment.issueId === null || threadId ? null : this.deps.worktrees.pathFor(assignment.continuesRunId))
      : null
    // A new worker can share the thread without continuing a native session.
    if (scope) {
      for (const id of this.active.keys()) {
        if (id === runId) break
        if (this.deps.journal.get(id)?.assignment.threadId === scope)
          throw new Error('Thread workspace is already in use')
      }
    }
    const history = scope ? this.deps.journal.all().filter(e => e.assignment.projectEnvironment?.threadScoped &&
      e.assignment.threadId === scope && e.assignment.deviceId === assignment.deviceId) : []
    const threadPath = threadId && this.deps.worktrees.threadWorktree(threadId, assignment.remoteUrl)
    const retained = history.find(e => e.assignment.runId !== runId && e.worktree === threadPath)
    const primary = {
      ownedRunIds: history.filter(e => e.assignment.issueId !== null && e.assignment.remoteUrl === assignment.remoteUrl)
        .map(e => e.assignment.runId),
      publishRunId: assignment.issueId === null ? undefined : runId,
    }
    const original = entry.worktree ?? previousTree ?? retained?.worktree ?? null
    if (threadId && original) {
      if (original !== threadPath)
        throw new CheckpointRecoveryError('Original thread workspace does not match this repository.')
      await this.deps.worktrees.prepareThreadWorktree(threadId, assignment.remoteUrl, repo.path, 'HEAD', true, preparationSignal, primary)
    }
    const continued = threadId && !entry.worktree ? original
      : previousTree ? await this.deps.worktrees.continueFrom(repo.path, previousTree, runId) : null
    if ((assignment.issueId === null || threadId) && assignment.continuesRunId && !entry.worktree && !continued && !assignment.resumeFrom)
      throw new CheckpointRecoveryError('Original thread workspace is unavailable.')
    if (assignment.requireSessionResume && !entry.worktree && !continued)
      throw new Error(
        "Original question worktree is unavailable; a fresh task cannot replace it",
      )
    if (claudeGoal && !entry.worktree && !continued)
      throw new Error('Original Claude session is unavailable for Goal')
    if (assignment.resumeSessionId && !entry.worktree && !continued)
      throw new Error('The original session worktree is unavailable')
    if (assignment.requireWorktreeContinuation && !entry.worktree && !continued)
      throw new CheckpointRecoveryError('Original worktree is unavailable and there is no usable recovery snapshot.')
    let usedEnvironmentSnapshot = false
    let portableCheckoutBase: string | undefined
    const worktree =
      entry.worktree ??
      continued ??
      (await this.stage(runId, "worktree", async () => {
        const requestedStart = await this.startPoint(runId, repo, assignment)
        if (threadId) {
          if (assignment.resumeFrom && (startup?.length || existsSync(this.deps.worktrees.threadWorktree(threadId, assignment.remoteUrl))))
            throw new CheckpointRecoveryError('The original thread repositories are required to restore this workspace.')
          return this.deps.worktrees.prepareThreadWorktree(threadId, assignment.remoteUrl, repo.path, requestedStart, false, preparationSignal, primary)
        }
        if (assignment.portableTaskWorkspace) {
          portableCheckoutBase = await this.deps.worktrees.portableWorktreeBase(repo.path, requestedStart, assignment.portableTaskWorkspace.headSha)
          if (portableCheckoutBase !== assignment.portableTaskWorkspace.headSha)
            log.info({ runId, archivedHead: assignment.portableTaskWorkspace.headSha, checkoutHead: portableCheckoutBase },
              'Restoring archived task files on the current authorized checkout')
        }
        const start = portableCheckoutBase ?? requestedStart
        if (assignment.projectEnvironment?.fromSnapshot && !runPolicy(assignment.policy).readOnly &&
          (!startupDirectory || !assignment.projectEnvironment.setup?.command || assignment.projectEnvironment.setup.maintenance?.trim())) {
          const prepared = await this.deps.worktrees.createFromEnvironmentSnapshot(runId, repo.path, start, Boolean(assignment.projectEnvironment.setup?.maintenance?.trim()))
          if (prepared) {
            usedEnvironmentSnapshot = true
            return prepared
          }
        }
        return this.deps.worktrees.create(runId, repo.path, start)
      }))
    const restoredPortable = !entry.worktree && Boolean(assignment.portableTaskWorkspace)
    if (restoredPortable && assignment.portableTaskWorkspace) {
      if (!portableCheckoutBase || continued || assignment.requireSessionResume || assignment.resumeFrom || fixedCandidateSha(assignment))
        throw new CheckpointRecoveryError('Portable task workspace conflicts with the original worktree or recovery snapshot.')
      await this.deps.worktrees.restorePortableWorkspace(runId, assignment.portableTaskWorkspace, portableCheckoutBase)
    }
    run.workspaceControl?.setWorktree(worktree)
    // continueFrom has verified the original tree and moved HEAD. Persist the
    // inherited diff base before any cancellable auxiliary clone can start.
    const inheritedBase = continued && assignment.continuesRunId
      ? this.deps.journal.get(assignment.continuesRunId)?.baseCommit
      : retained?.baseCommit
    if (continued && run.prelaunch) {
      const baseCommit = inheritedBase ?? await headCommit(repo.path, worktree)
      entry = this.deps.journal.update(runId, { worktree, baseCommit })
      run.prelaunch = 'ready'
    }
    if (this.stopping) return
    if (startupDirectory) {
      if (run.prelaunch && run.cancelRequested) return
      if (!this.deps.prepareEnvironmentRepositories) throw new Error('Environment repository checkout unavailable')
      try {
        const cleanup = await this.deps.prepareEnvironmentRepositories(assignment,
          scope ? startupDirectory : join(worktree, startupDirectory), preparationSignal,
          Boolean(original || assignment.portableTaskWorkspace || history.some(e => e.worktree && e.assignment.projectEnvironment?.startupRepositories?.length)))
        if (cleanup) run.removeEnvironmentRepositories = cleanup
      } catch (error) {
        // A generic rejection cannot distinguish aborted Git from failed
        // cleanup. Only the checkout owner can attest to both.
        if (run.prelaunch && !(error instanceof EnvironmentCheckoutCancelled && preparationSignal.aborted))
          run.prelaunch = 'initializing'
        throw error
      }
      if (this.stopping) return
    }
    if (!entry.worktree) {
      // A continued worktree was bootstrapped by the run that made it.
      // The commit checkpoints diff against: a continued worktree keeps the
      // earlier run's, so its checkpoints still carry everything since.
      const baseCommit = inheritedBase ?? await headCommit(repo.path, worktree)
      // git worktree add can finish successfully after Stop. A fresh tree
      // needs no further writes only if no restoration or setup is pending.
      // Check after reading HEAD too, since cancellation can race that read.
      if (run.prelaunch && run.cancelRequested) {
        if (assignment.resumeFrom || restoredPortable || repo.setup || assignment.projectEnvironment?.setup ||
          existsSync(join(repo.path, WORKTREE_INCLUDE_FILE)) || existsSync(join(worktree, WORKTREE_INCLUDE_FILE))) return
        this.deps.journal.update(runId, { worktree, baseCommit })
        run.prelaunch = 'ready'
        return
      }
      // Taking over from a machine that went offline: its saved work goes
      // on as uncommitted changes, before setup sees the tree.
      if (!continued && !restoredPortable && assignment.resumeFrom) {
        const applied = await applyCheckpoint({
          repoPath: repo.path,
          worktree,
          checkpoint: assignment.resumeFrom,
        })
        if (!applied) throw new CheckpointRecoveryError('Checkpoint patch could not be restored. Restore the original worktree before retrying.')
        log.info(
          { files: assignment.resumeFrom.files, applied },
          "checkpoint from the earlier attempt",
        )
      }
      const policy = runPolicy(assignment.policy)
      if (run.prelaunch && run.cancelRequested) return
      // The repository's and the project's setup recipes run as configured
      // (ADR 2026-11-27-1615); only a read-only check skips them.
      const setup = policy.readOnly === true ? 'read-only' : continued ? 'continued' : this.deps.bootstrap ? await this.deps.bootstrap(worktree, repo) : await this.deps.worktrees.bootstrap(worktree, repo.path, repo.setup)
      if (!continued && !policy.readOnly && assignment.projectEnvironment?.setup) {
        if (run.prelaunch && run.cancelRequested) return
        const { setup } = assignment.projectEnvironment
        const recipe = usedEnvironmentSnapshot ? { ...setup, command: setup.maintenance } : setup
        await this.deps.worktrees.bootstrap(worktree, repo.path, recipe, taskEnv, { includeWorktreeFile: false })
      }
      log.info({ worktree, setup }, "worktree ready")
      this.deps.journal.update(runId, { worktree, baseCommit })
      if (restoredPortable) await this.deps.worktrees.clearPortableWorkspace(runId)
      if (run.prelaunch) run.prelaunch = 'ready'
    }
    if (this.stopping || (run.prelaunch && run.cancelRequested)) return

    const checkSha = fixedCandidateSha(assignment)
    if (checkSha) await fixedCheckSnapshot(repo.path, worktree, checkSha)
    const preparedSession = await run.sessionPreparing
    const mailbox = await run.mailboxPreparing
    // A STOP/lease transition may win the handshake's final Promise handoff.
    // Own the returned callback before refusing; never start a CLI first.
    if (this.stopping) return
    if (run.cancelRequested) { this.finishPreparationStop(runId, run); return }
    if (mailbox) checkMailbox()
    const toolApproval = await prepareGate(mailbox, worktree)
    if (this.stopping) { toolApproval?.revoke(); return }
    if (run.cancelRequested || run.abort.signal.aborted) { toolApproval?.revoke(); this.finishPreparationStop(runId, run); return }
    if (toolApproval) {
      try { checkMailbox() } catch (error) { toolApproval.revoke(); throw error }
    }
    // Shared Drive folders are on this machine before the agent starts.
    if (!run.drive && this.deps.prepareRunDrive) {
      run.drive = await this.deps.prepareRunDrive(assignment, run.abort.signal).catch(() => undefined)
      if (run.drive && !await run.drive.pull()) this.deps.log.warn({ run_id: runId }, "Drive pull incomplete")
    }
    const driveBrief = run.drive?.folders.length ? `Shared Drive folders on this machine (edits sync at checkpoints and when you finish. Removing a local file does not delete it from Drive; use drive_write explicitly for that. A version conflict keeps your copy beside the newer one when possible):\n${run.drive.folders.map(folder => `- ${folder.scope}: ${folder.path}${folder.write ? '' : ' (read-only)'}`).join('\n')}` : undefined
    const options = { ...baseOptions, cwd: worktree, toolApproval, mailbox: run.mailbox }

    const { resuming, continueSession } = threadContinuation(assignment, entry, {
      supportsResume: adapter.capabilities.supportsResume, continued: continued !== null,
      ownWorktree: this.deps.worktrees.pathFor(runId), claudeGoal,
    })
    if (assignment.followUpControl?.kind === "compact" && !resuming &&
        (!continueSession || preparedSession || assignment.subscriptionBinding ||
          (assignment.modelCredential && this.deps.startCredential))) {
      this.emit(runId, {
        type: "data-system-event",
        data: { kind: "status", status: "idle", compactResult: "failed", compactError: "Original harness session is unavailable for compaction" },
      })
      throw new Error("compact_session_unavailable")
    }
    const startBound = assignment.subscriptionBinding ? this.deps.startSubscription
      : assignment.modelCredential && this.deps.startCredential
    const input = !startBound && resuming ? undefined : await materializeRunInput(assignment, this.chatFileSource(run, assignment), [run.secretBridge?.instructions, driveBrief], continueSession)
    await assertRunWorktree(repo.path, worktree, runId)
    const { policyDigest, fixtureDigest } = await checkExecutionInputs(
      assignment, this.deps.journal.get(runId)?.baseCommit, repo.path, worktree,
    )
    let session: AgentSession | undefined
    if (assignment.subscriptionBinding && (!assignment.subscriptionContext || !assignment.modelCredential)) {
      throw new CodedError('subscription_hosted_runtime_unavailable', { detail: 'assignment_invalid' })
    }
    // A resumed adapter may already have edited this tree, even if its start
    // was interrupted before a session ID could be recorded.
    if (initialClaim && hasThreadSiblings(assignment)) {
      const { trees } = await threadRepositoryChanges(this.deps, assignment, worktree, preparationSignal)
      this.deps.journal.update(runId, { repositoryTurnBases: trees })
    } else if (initialClaim && assignment.issueId === null) {
      const turnBaseTree = await snapshotTree(repo.path, worktree, undefined, preparationSignal).catch(() => {
        if (!preparationSignal.aborted) log.warn('Standalone turn baseline unavailable')
      })
      if (turnBaseTree) this.deps.journal.update(runId, { turnBaseTree })
    }
    if (this.stopping) return
    if (run.cancelRequested) { this.finishPreparationStop(runId, run); return }
    // Close the window before calling any adapter, including credential and
    // subscription starts which can spawn and then reject without a session.
    run.prelaunch = undefined
    try {
      session = await this.stage(runId, "agent_start", async () => {
        if (preparedSession && input) return preparedSession.start({ ...options, ...input })
        if (assignment.subscriptionBinding && !startBound)
          throw new CodedError('subscription_hosted_runtime_unavailable', { detail: 'runner_missing' })
        if (!input) return adapter.resume(entry.sessionId!, options)
        const start = { ...options, ...input }
        // Keep the durable delivery fence before either supported question path.
        if (assignment.requireSessionResume && !resuming && (!startBound || assignment.subscriptionBinding))
          this.deps.journal.update(runId, { questionResumeState: "starting" })
        const launchLocal = (target: AgentAdapter, opts: StartOptions) =>
          this.localSessions.start(target, opts, this.deps.adapterStateDir, this.deps.computerProvider)
        if (startBound) return startBound(assignment, start, launchLocal)
        return launchLocal(adapter, start)
      }, undefined, preparedSession)
      const evidence: SessionEvidence = {}
      if (assignment.requireSessionResume) {
        if (session.sessionId !== assignment.resumeSessionId)
          throw new Error("Question continuation returned a different session; execution stopped")
        evidence.questionResumeState = "accepted"
      }
      const receipt = assignment.skillReceipt
      if (receipt) {
        if (assignment.harness === "mock" || !session.sessionId || (resuming && session.sessionId !== entry.sessionId))
          throw new Error("Skill mount requires the actual original harness session")
        verifySkillAssignment(assignment)
        const file = join(runPaths(this.deps.adapterStateDir, runId).runDir,
          SKILLS_DIR, skillSlug(assignment.skills![0].name), SKILL_BODY_FILE)
        verifyMountedSkill(file, receipt)
        const mount = runSkillMount.parse({ receiptId: receipt.id, versionId: receipt.artifact.versionId,
          sha256: receipt.artifact.sha256, sessionId: session.sessionId, mountedAt: new Date().toISOString() })
        const previous = entry.skillMount
        if (previous && (previous.receiptId !== mount.receiptId || previous.versionId !== mount.versionId ||
          previous.sha256 !== mount.sha256 || previous.sessionId !== mount.sessionId))
          throw new Error("Skill mount receipt or session changed during resume")
        const observedModel = session.runtimeModel ?? (resuming && session.replayedHandoff && previous
          ? entry.runtime?.observedModel ?? entry.execution?.observedModel ?? null : null)
        const runtime = { harness: assignment.harness, requestedModel: assignment.model ?? null, observedModel, policyDigest }
        evidence.skillMount = previous ?? mount
        evidence.runtime = runRuntime.parse({ ...runtime, sourceCommit: this.deps.journal.get(runId)?.baseCommit })
        if (assignment.benchmark) evidence.execution = runExecution.parse({ ...assignment.benchmark, ...runtime, fixtureDigest, verifyCommand: assignment.verifyCommand })
      }
      // Publish running only after one journal write binds the verified mount,
      // question delivery and actual session. The wire patch stays allowlisted.
      run.session = session
      if (entry.state !== "running" || !resuming)
        this.setState(runId, "running", { ...evidence, sessionId: session.sessionId, worktree })
      else if (receipt || assignment.requireSessionResume)
        this.deps.journal.update(runId, evidence)
      this.deps.onSessionReady?.(runId)
    } catch (error) {
      if (assignment.skillReceipt) this.deps.journal.update(runId, { skillMount: undefined, execution: undefined, runtime: undefined })
      if (session) await session.cancel()
      else if (assignment.followUpControl?.kind === "compact") {
        this.emit(runId, {
          type: "data-system-event",
          data: { kind: "status", status: "idle", compactResult: "failed", compactError: error instanceof Error ? error.message : String(error) },
        })
      }
      throw error
    }
    log.info({ session_id: session.sessionId, resuming, continued: session.sessionId === continueSession?.sessionId }, "session open")
    recordModel(session.sessionId, session.runtimeModel)
    if (run.cancelRequested) await this.requestCancel(runId, run)

    const iterator = session.events()[Symbol.asyncIterator]()
    const timedToolChunk = toolDuration()
    const aborted = abortPromise(run.abort.signal)
    try {
      for (;;) {
        const next = await Promise.race([iterator.next(), aborted])
        if (this.stopping) return
        const event: AgentEvent =
          next === ABORTED
            ? // The session ignored cancel: detach and end the run here.
              {
                type: "exit",
                outcome: "cancelled",
                error: "Session did not stop after cancel; detached",
              }
            : next.done
              ? {
                  type: "exit",
                  outcome: "failed",
                  error: "Session ended without an exit event",
                }
              : next.value
        if (event.type === 'progress') { run.lastProgressAt = Date.now(); continue }
        if (event.type === 'input' || event.type === 'input_resolved') {
          if (event.type === 'input') {
            const { request } = event.pending
            const masker = this.maskers.get(runId)
            // Never publish a question whose SDK reply keys would be redacted.
            const keys = request.method === 'AskUserQuestion'
              ? request.params.questions.map(q => q.question) : request.params.questions.map(q => q.id)
            if (!session.sessionId || run.cancelRequested || run.toolApproval?.revoked ||
              (masker && [request.requestId, ...keys].some(key => masker.text(key) !== key))) {
              event.pending.reply()
              continue
            }
            run.inputs.set(request.requestId, event.pending)
          } else if (!run.inputs.delete(event.requestId)) continue
          run.lastProgressAt = Date.now()
          this.setState(runId, waitingForInput(run) ? 'waiting_input' : 'running', {}, event.type === 'input'
            ? { inputRequest: event.pending.request } : { inputResolved: event.requestId })
          continue
        }
        if (event.type === "chunk") {
          // Streamed text is not progress; tool calls, steps and files are.
          if (!event.chunk.type.endsWith("-delta"))
            run.lastProgressAt = Date.now()
          if ((event.chunk.type === "tool-output-available" && !event.chunk.preliminary) || event.chunk.type === "tool-output-error") {
            run.checkpointDue = true
            // A tool call ended, perhaps submit_capture: upload in the background.
            void this.deps.captures?.flush(runId)
          }
          this.emit(runId, timedToolChunk(event.chunk))
          continue
        }
        run.sessionEnded = true
        run.sessionExited = next !== ABORTED && !next.done && event.sessionExited !== false
        run.sessionIdle = next !== ABORTED && !next.done && event.sessionExited === false &&
          event.sessionIdle === true && event.outcome === 'succeeded' && !run.cancelRequested && !run.forcedStop
        clearTimeout(run.cancelTimer)
        if (run.cancelRequested) run.abort.abort()
        const finishingSignal = AbortSignal.any([this.stopController.signal, run.abort.signal])
        run.runtimeTiming?.finishing()
        await this.closeMailbox(run)
        const publication = await verifyAndPublish({
          deps: this.deps,
          runId,
          worktree,
          repo,
          assignment,
          signal: finishingSignal,
          assertLive: () => this.assertFinishingRunLive(runId, finishingSignal),
          githubEnvironment: run.github?.env,
          active: run,
          isStopping: () => this.stopping,
          logPublishError: (error) => this.deps.log.error({ run_id: runId, err: this.logError(runId, error) }, "publish failed"),
          emitPublish: (data) => this.emit(runId, { type: "data-publish", data }),
        }, event)
        if (!publication) return
        let { report } = publication
        // Captures go up before the run reports its end; a stopping daemon does not wait for them.
        // Once a standalone CLI has actually exited or settled cleanly idle, Stop has done its job.
        // Drain captures under the daemon shutdown signal and upload deadline.
        const captureSignal = assignment.issueId === null && (run.sessionExited || run.sessionIdle) && !run.forcedStop
          ? this.stopController.signal : finishingSignal
        const capturesSaved = !this.stopping && await this.flushCaptures(runId, captureSignal)
        const { stopReason } = publication
        const checkpoint = await this.saveTerminalCheckpoint(runId, run, capturesSaved)
        if (stopReason === "provider_failure" || stopReason === "quota_exhausted") report = { ...report, providerCheckpoint: checkpoint.checkpoint }
        if (this.stopping) return
        const recorded = this.finish(runId, stopReason, publication.error, report, event.failureDetails)
        log.info(
          { outcome: event.outcome, stop_reason: recorded },
          "run ended",
        )
        // A stopped or failed run that changed nothing leaves no worktree or
        // branch behind. A finished chat turn keeps its worktree: the next
        // message continues the session there.
        await this.discardIfEmpty(runId)
        return
      }
    } finally {
      if (this.stopping || run.abort.signal.aborted) {
        // Let go of the session; its CLI keeps it resumable.
        try {
          void iterator.return?.()?.catch(() => undefined)
        } catch {
          // An iterator that cannot be closed early is just dropped.
        }
        void Promise.resolve(session.detach?.()).catch(() => undefined)
      }
    }
  }
}

const ABORTED = Symbol("aborted")

function abortPromise(signal: AbortSignal): Promise<typeof ABORTED> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(ABORTED)
    else
      signal.addEventListener("abort", () => resolve(ABORTED), { once: true })
  })
}

/**
 * Stop reasons whose worktree stays: the next message continues the session
 * there (a finished chat turn, a question waiting for its answer). Every
 * other ended run, except a verified hand-in, is cleaned up when it left no
 * commit and no change.
 */
const KEEP_WORKTREE: readonly StopReason[] = ["turn_ended", "plan_finished", "goal_finished", "goal_stopped", "asked_human", "quota_exhausted", "provider_failure"]

/** Only an adapter's explicit wrapper is trusted, including hosted startup wrappers. */
function startupProviderFailure(error: unknown): ProviderFailure | undefined {
  for (let depth = 0; depth < 5 && error instanceof Error; depth++, error = error.cause) {
    if (error instanceof ProviderFailureError) return error.providerFailure
  }
  return undefined
}

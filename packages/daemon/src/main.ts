import type { McpDeviceCheckCommand } from '@mikka/protocol/mcp-check'
import { captureRunFailure } from "@mikka/protocol/run-failure"
import { sensitiveRunInput } from './agents/run-input'
// Daemon boot, shared by every mode (ADR 0004): started by the desktop app,
// headless `mikka daemon`, and `tsx watch` in dev.
//
//   lock data dir -> secret -> journal / outbox / worktrees -> RPC socket
//   -> resume journaled runs -> the device session (decision 2026-11-17-2215):
//      register, take a gateway ticket and hold its WebSocket. On open and on
//      every `work` push, one pass reads commands and run control (handing
//      messages and stops to the runs' sessions, ADR 0018), sends a report if
//      something changed, runs device commands, reads repositories, flushes
//      the outbox, claims queued runs and prunes worktrees. A dropped socket
//      is redialed with backoff.
//   -> an explicitly enabled local Eve session checks the same registered
//      server for work, only while that device's gateway is connected.
//   -> local timer: lease deadline + watchdog, installed harness rescan,
//      held device commands and changed checkpoints. It sends nothing unless
//      something changed and the session is open.
import { randomBytes } from "node:crypto"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { arch, hostname, platform } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  COMMANDS_MAX_SKIP,
  DAEMON_PROTOCOL_VERSION,
  DAEMON_RPC_ERRORS,
  isTerminalRunState,
  type DaemonStatus,
  type DeviceManagementCommand,
  type DeviceReport,
  type DeviceReportResult,
  type Harness,
  unknownQuotaReport,
  type RunCommand,
} from "@mikka/protocol"

import { MockAdapter } from "./adapters/mock"
import type { AgentAdapter } from "./adapters/types"
import { publishRun, snapshotTree } from "./agents/publish"
import { agentPublishedReceipt, githubReceiptEnvironment } from './agents/github-runtime'
import { checkoutEnvironmentRepositories } from './environment-repositories'
import { prepareLocalGitHub } from './agents/local-github'
import { runPaths } from "./agents/run-context"
import { CAPTURES_DIR, CaptureUploader } from "./captures"
import { verifyExpectedOrigin } from "./fs-browse"
import {
  DaemonError,
  DaemonUpgradeRequiredError,
  DeviceGatewayRequiredError,
  DeviceSessionRequiredError,
  InvalidIdError,
  RunNotFoundError,
  ServerUnreachableError,
} from "./errors"
import { writeFileAtomic, writeJsonAtomic } from "./fs-util"
import { newerStableVersion, recordUpdateFailure, reportedUpdateFailure, updateAllowed } from "./auto-update"
import { restartService, uninstallService } from "./service"
import { detectDeviceType } from "./device-type"
import { HarnessInventory } from "./harnesses"
import { writeCloudRegistration } from "./cloud-registration"
import { sweepRunCredentials } from "./agents/harness-home"
import { createLocalAdapters } from "./local-adapters"
import { isSafeId } from "./ids"
import { acquireCloudWorkspaceControl } from './runs/workspace-control'
import { lockDaemonProfile, readDaemonProfile, type DaemonOptions, type DaemonSessionState } from "./daemon-startup"
import { closeLogger, createLogger, type Logger } from "./log"
import { Outbox } from "./outbox"
import type { RunTraceContext } from '@mikka/protocol/trace-context'
import { QuotaPoller } from "./quota/poller"
import { DAEMON_VERSION, daemonPaths, type DaemonPaths } from "./paths"
import { daemonTracer, runIdHash } from "./tracing"
import { decide, pushDecision, runPolicy } from "./permissions"
import { RpcServer, type RpcHandlers } from "./rpc/server"
import { RunJournal } from "./runs/journal"
import { baseReport } from "./runs/publication"
import { RunSupervisor } from "./runs/supervisor"
import { DEVICE_GATEWAY_UPDATE_REQUIRED_CODE, DeviceGatewayClosedError, DeviceSession, type DeviceSessionVerdict } from "./device-gateway"
import type { DeviceRepo, RunAssignment } from "./server-link"
import { writeDeviceStatusSnapshot, type DeviceFile } from "./device-file"
import { SessionRejectedError } from "./server-link-http"
import { CLOUD_SERVER } from './device-server'
import { DeviceForeman } from './local-service'
import { WorktreeManager } from "./worktrees"
import { readWorkspaceReceipt } from './coding-workspace/files'
import { readWorkspaceDiffReceipt } from './coding-workspace/diff'
import { handleWorkspaceGitRequest } from './coding-workspace/git'
import type { WorkspaceReadCommand } from '@mikka/protocol/coding-workspace'
import { RepositoryCache } from "./repositories"
import { prepareRunRepository } from './run-repository'
import { daemonTestMode, normalizeRepository } from "@mikka/protocol/repository"
import { createHostedBotRunner } from "./subscription-hosted-runner"
import { ComputerBroker } from "./computer/broker.mjs"
import { detectComputerDriver, executeDriver, type ComputerDriver } from "./computer/driver.mjs"
import { createHostedComputerExecutor } from "./computer/credential-executor"
import { localComputerMcp } from "./computer/local-grant.mjs"

export type { DaemonOptions, DaemonSessionState } from "./daemon-startup"
export * from "./server-link"
export { DAEMON_VERSION, daemonPaths, defaultDataDir } from "./paths"

/** The local timer: lease deadline and watchdog, rescans, held device commands. No request. */
const LOCAL_CHECK_MS = 5_000
/** How often the local timer looks for changed checkpoints; an unchanged tree sends nothing. */
const CHECKPOINT_SCAN_MS = 15_000
/** A cloud worker asks for its next token this long before the current one expires. */
const CLOUD_CREDENTIAL_ROTATE_BEFORE_MS = 60 * 60_000
/** setTimeout's ceiling; a later deadline re-arms when it fires. */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * A subscription must belong to the desktop owner even on older claims without
 * a policy envelope. verifyRunPolicy checks each envelope’s signature and freshness.
 */
function cloudComputerGrantMatches(assignment: RunAssignment | undefined, runId: string, deviceId: string | undefined): boolean {
  if (!assignment?.computer || !deviceId || assignment.runId !== runId || assignment.deviceId !== deviceId) return false
  if (assignment.subscriptionBinding && assignment.subscriptionBinding.ownerId !== assignment.computer.ownerId) return false
  const snapshot = assignment.policySnapshot?.payload
  return !snapshot || (snapshot.runId === runId && snapshot.deviceId === deviceId && snapshot.ownerId === assignment.computer.ownerId)
}

export class Daemon {
  readonly paths: DaemonPaths
  readonly log: Logger
  private releaseLock: (() => Promise<void>) | null = null
  private rpc: RpcServer | null = null
  private outbox!: Outbox
  private registrationTraceContext?: RunTraceContext
  private journal!: RunJournal
  private readonly workspaceReads = new Set<string>()
  private captureUploader!: CaptureUploader
  private worktrees!: WorktreeManager
  private repositories!: RepositoryCache
  supervisor!: RunSupervisor
  private device: DeviceFile = {}
  private inventory!: HarnessInventory
  private inventoryReady!: Promise<void>
  private server: DaemonStatus["server"] = "unregistered"
  private updating = false
  /** Shared by session passes and RPC so one run has one claim. */
  private claims = new Map<string, ReturnType<Daemon['claimAndStartInternal']>>()
  /** The newest release a server named; each commands read sends it. */
  private knownLatest: string | undefined
  private maintenance: Promise<void> | null = null
  private updateVersion: string | undefined
  private draining = false
  private stopped = false
  private stopPromise: Promise<void> | null = null
  private starting: Promise<Daemon> | null = null
  private readonly localAgents: boolean
  /** Registered (or re-registered) with the server since this start. */
  private registered = false
  private registration?: { ownerId: string; foremanModel?: string | null }
  private foreman?: DeviceForeman
  private closingForeman: Promise<void> = Promise.resolve()
  /** Run ids the server sent that were refused as unsafe (reported once). */
  private refusedRuns = new Set<string>()
  /** Runs a commands read reported queued: being claimed, or failed until the next pass retries them. */
  private queuedClaims = new Map<string, "claiming" | "failed">()
  private deferredQueueClaims = new Set<string>()
  private quota: QuotaPoller | null = null
  /** Aborts the daemon's own requests (claims, reads) when it stops. */
  private lifetime = new AbortController()
  /** The device session: its socket is the daemon's only standing link to the server. */
  private session: DeviceSession | null = null
  /** The session socket is open. */
  private sessionOpen = false
  /** Set when the daemon cannot use this server: it must update, or the server has no gateway. */
  private blocked: "update_required" | "gateway_required" | null = null
  /** The release a 426 or npm named for a daemon that must update. */
  private requiredVersion: string | undefined
  /** The last report the server took, as sent; a report goes out only when this changes. */
  private lastReport: string | undefined
  /** The socket opened since the last report: send one even if nothing changed. */
  private reportOnOpen = false
  /** A device command waiting to run (until idle, or until its runs end). */
  private heldDeviceCommand: DeviceManagementCommand | undefined
  private mcpChecks = new Map<string, Promise<void>>()
  private completedMcpChecks = new Set<string>()
  private heldCommandPass: Promise<void> | null = null
  /** The cloud worker's token expires within the hour: the next report asks for its successor. */
  private rotationDue = false
  private rotationTimer: NodeJS.Timeout | null = null
  private localTimer: NodeJS.Timeout | null = null
  private lastCheckpointScan = 0
  private checkpointScan: Promise<void> | null = null
  /** Resolved when a credential arrives (`device.setCredential`). */
  private credentialArrived = new Set<() => void>()
  private deviceType: "laptop" | "server" | undefined
  private cloudComputerBroker: ComputerBroker | null = null
  private localComputerDriver: ComputerDriver | null = null
  private localComputerBroker: ComputerBroker | null = null
  /** Messages handed to an agent whose delivery the server has not taken yet. */
  private unacked = new Set<string>()
  private refusedSteers = new Set<string>()
  /** Runs this daemon already started cancelling for a stop request. */
  private stopping = new Set<string>()
  private pausingGoals = new Set<string>()
  /** Runs this daemon has ended, whose end the server may not have yet. */
  private ended = new Set<string>()
  /** The server work in flight (a pass, a registration, a report); the next one starts after it. */
  private syncing: Promise<unknown> = Promise.resolve()
  private initialRunHint?: string
  /** An early claim must retain the first sync's complete repository settings. */
  private initialRepositorySync?: { runId: string; ready: Promise<void>; repository?: Promise<DeviceRepo | undefined>; received?: (repo?: DeviceRepo) => void }

  constructor(private readonly options: DaemonOptions) {
    // A JavaScript embedder may still require its own launcher. Never bypass it.
    if (options.agentSandbox != null) throw new TypeError("Custom agent launchers are unsupported")
    this.paths = daemonPaths(options.dataDir)
    this.log = options.log ?? createLogger({ dir: this.paths.logs })
    this.initialRunHint = options.initialRunId
    // Hosted subscriptions start their CLIs through the hosted runner.
    this.localAgents = !options.hostedSubscriptions && options.agentSandbox !== null
    if (this.ownServer) this.options = { ...options, autoUpdate: undefined, modelProbe: false, quotaSource: null }
  }

  private get ownServer() {
    return !this.options.hostedSubscriptions && !!this.options.link.serverUrl && this.options.link.serverUrl !== CLOUD_SERVER
  }

  async start() {
    this.starting = this.startInternal()
    try {
      return await this.starting
    } catch (error) {
      await this.stop().catch((err: unknown) => {
        this.log.warn({ err }, "daemon startup cleanup failed")
      })
      throw error
    }
  }

  private async startInternal() {
    const { paths } = this
    this.releaseLock = await lockDaemonProfile(paths, (error) => this.onLockCompromised(error))
    if (this.stopped) throw new Error("daemon stopped during startup")
    const secret = this.ensureSecret()
    this.device = readDaemonProfile(paths, this.options, this.log)
    if (this.options.credential)
      this.saveDevice({ credential: this.options.credential, serverUrl: this.options.link.serverUrl })

    this.journal = new RunJournal(paths.journal)
    this.captureUploader = new CaptureUploader((runId) => join(runPaths(paths.adapterState, runId).runDir, CAPTURES_DIR), this.options.link, this.log, join(paths.dataDir, "capture-pending"))
    this.outbox = new Outbox(
      paths.outbox,
      this.options.link,
      this.log,
      undefined,
      (runId, _item, error) => this.supervisor.markUndeliverable(runId, error),
      this.options.retainResources,
      runId => this.journal.get(runId)?.assignment.traceContext,
    )
    this.worktrees = new WorktreeManager(this.options.taskRegistered ? '/workspace/worktrees' : paths.worktrees,
      this.options.retainResources, Boolean(this.options.taskRegistered || this.options.e2bContainerRuntime))
    this.repositories = new RepositoryCache(this.options.taskRegistered ? '/workspace/repos' : paths.repos, undefined, this.options.retainResources)
    // Any route's 426 stops the daemon before its next request.
    this.options.link.onUpgradeRequired?.(latest => this.enterUpdateRequired(latest))
    if (this.stopped) throw new Error("daemon stopped during startup")
    if (this.localAgents) this.localComputerDriver = await detectComputerDriver()
    if (this.localComputerDriver) {
      this.localComputerBroker = new ComputerBroker({
        driver: this.localComputerDriver,
        socketPath: join(paths.dataDir, 'local-computer.sock'),
        transport: 'tcp',
        permitted: runId => {
          const assignment = this.journal.get(runId)?.assignment
          return Boolean(!this.stopped && this.registered && assignment?.localComputer && !assignment.computer &&
            assignment.deviceId === this.device.deviceId && assignment.policy?.permissions.computer_use &&
            decide('computer_use', { policy: assignment.policy }) !== 'deny' && this.supervisor?.computerRunAllowed(runId))
        },
        execute: async (driver, call, display, runId, context) => {
          const initial = this.journal.get(runId)?.assignment.localComputer
          if (!initial || display !== undefined) throw new Error('Local computer unavailable')
          const recheck = async () => {
            const current = this.journal.get(runId)?.assignment.localComputer
            context.assertLive()
            if (!this.supervisor.computerRunAllowed(runId) || !current || current.botId !== initial.botId || current.ownerId !== initial.ownerId || current.workspaceId !== initial.workspaceId || current.permission !== initial.permission)
              throw new Error('Local computer authority changed')
          }
          try {
            await recheck()
            return await executeDriver(driver, call, undefined, undefined, context.assertLive, recheck)
          } catch (error) {
            this.localComputerBroker?.spec(runId, 'deny')
            throw error
          }
        },
      })
      await this.localComputerBroker.listen()
    }
    if (this.options.cloudComputer) {
      if (!this.options.hostedSubscriptions || !this.options.e2bContainerRuntime || this.options.computerBroker) throw new Error("Cloud computer runtime unavailable")
      const driver = await detectComputerDriver('/opt/mikka/computer/cua-driver')
      if (!driver) throw new Error("Cloud computer driver unavailable")
      const liveComputer = (runId: string, display: string | undefined) => {
        const entry = this.journal.get(runId)
        const computer = entry?.assignment.computer
        if (this.stopped || !this.registered || !computer || computer.display !== display || !cloudComputerGrantMatches(entry?.assignment, runId, this.device.deviceId) || !this.supervisor.computerRunAllowed(runId)) throw new Error('Cloud computer run unavailable')
        return computer
      }
      const executeOrdinary = async (current: typeof driver, call: import('./computer/driver.mjs').ComputerCall, display: string | undefined, runId: string, assertLive: () => void) => {
        const computer = liveComputer(runId, display)
        return executeDriver(current, call, display, { botId: computer.botId, ownerId: computer.ownerId }, assertLive)
      }
      this.cloudComputerBroker = new ComputerBroker({ driver, socketPath: join(paths.dataDir, 'computer.sock'),
        permitted: runId => {
          const entry = this.journal.get(runId)
          return Boolean(!this.stopped && this.registered && cloudComputerGrantMatches(entry?.assignment, runId, this.device.deviceId) && this.supervisor?.computerRunAllowed(runId))
        },
        execute: createHostedComputerExecutor({ liveComputer, executeOrdinary, authority: this.options.credentialExecutorAuthority }),
        // The server picks the desktop from the run's binding; the call names none.
        capture: async (runId, call, signal) => {
          const entry = this.journal.get(runId)
          if (this.stopped || !this.registered || !cloudComputerGrantMatches(entry?.assignment, runId, this.device.deviceId) || !this.supervisor.computerRunAllowed(runId) || !this.options.link.screenCapture) throw new Error('Cloud computer run unavailable')
          try {
            return await this.options.link.screenCapture(runId, call, signal)
          } catch (error) {
            // A refusal carries the server's own fixed wording (a recording already going, the person holds the desktop).
            const detail = error instanceof DaemonError && typeof (error.data as { error?: unknown } | undefined)?.error === 'string' ? (error.data as { error: string }).error : undefined
            throw Object.assign(new Error('Capture failed'), detail ? { safeMessage: detail, cause: error } : { cause: error })
          }
        },
      })
    }
    const hosted = this.options.hostedSubscriptions
      ? await createHostedBotRunner({
          stateDir: paths.adapterState,
          link: this.options.link,
          journal: this.journal,
          binaries: this.options.harnessBinaries,
          collectCliTiming: this.options.collectCliTiming,
          computerBroker: this.cloudComputerBroker ?? this.options.computerBroker,
        })
      : undefined
    await this.cloudComputerBroker?.listen()
    if (this.stopped) throw new Error("daemon stopped during startup")
    const store = { root: paths.harness }
    const allowInstall = this.options.link.serverUrl === CLOUD_SERVER
    const computerProvider = (runId: string) => this.localComputerFor(runId)
    const local = this.localAgents ? createLocalAdapters({
      stateDir: paths.adapterState,
      store, allowInstall,
      binaries: this.options.harnessBinaries,
      journal: this.journal,
      computerProvider,
    }) : undefined
    const adapters = local?.adapters ?? new Map<Harness, AgentAdapter>()
    if (daemonTestMode(process.env)) {
      adapters.set("mock", new MockAdapter({
        stateDir: paths.adapterState,
        fixturesDir: this.options.fixturesDir,
        speed: this.options.mockSpeed,
      }))
    }
    if (hosted) {
      const unbound = async () => { throw new Error("subscription_binding_required") }
      for (const harness of hosted.harnesses) {
        adapters.set(harness, {
          harness,
          // The hosted runner verifies its ledger and journal before native resume.
          capabilities: { supportsInterject: true, supportsResume: true },
          envAllow: [],
          start: unbound,
          resume: unbound,
        })
      }
    }
    this.inventory = new HarnessInventory(this.options, {
      store, adapters, hosted, allowInstall, log: this.log,
      computerBroker: Boolean(this.cloudComputerBroker),
      toolApproval: typeof this.options.link.prepareRunToolApproval === "function",
      nativeContext: Boolean(this.options.link.nativeContext),
    })
    this.supervisor = new RunSupervisor({
      runActivityChanged: active => this.rpc?.publishRunActivity(active),
      acquireWorkspaceControl: this.options.e2bContainerRuntime || this.options.taskRegistered
        ? (assignment, signal, onLost) => acquireCloudWorkspaceControl({ runId: assignment.runId, deviceId: assignment.deviceId, signal, onLost })
        : undefined,
      collectCliTiming: this.options.collectCliTiming,
      journal: this.journal,
      adapterStateDir: this.paths.adapterState,
      downloadChatFile: this.options.link.downloadChatFile?.bind(this.options.link),
      saveCheckpoint: this.options.link.checkpointRun?.bind(this.options.link),
      outbox: this.outbox,
      worktrees: this.worktrees,
      adapters, computerProvider,
      startSubscription: hosted ? (assignment, options) => hosted.start(assignment, options) : local?.startSubscription,
      startCredential: hosted?.start,
      prepareSubscription: hosted?.prepare,
      prepareRunMailbox: this.options.link.prepareRunMailbox?.bind(this.options.link),
      prepareRunDrive: this.options.link.prepareRunDrive?.bind(this.options.link),
      prepareRunToolApproval: this.options.link.prepareRunToolApproval?.bind(this.options.link),
      prepareRunGitHub: hosted ? undefined : (assignment, signal, onCredential) => prepareLocalGitHub(assignment, {
        stateDir: join(this.paths.adapterState, 'github'), link: this.options.link, signal, onCredential,
        onRefreshError: () => this.log.warn({ event: 'github_refresh_deferred' }, 'GitHub renewal will retry in the background'),
      }),
      verifyRunPolicy: this.options.link.verifyRunPolicy ? async (assignment,signal) => {
        // resumeAll runs before the first sync; establish the existing device
        // session before fetching the independent signing context.
        if (!this.device.credential) throw new Error('Current policy device credential unavailable')
        if (!this.registered || !this.device.deviceId) await this.register(this.device.credential)
        return this.options.link.verifyRunPolicy!(assignment,signal)
      } : undefined,
      bootstrap: hosted
        ? async (worktree, repo) => {
            if (
              repo.setup?.copyFiles.some((path) =>
                /(^|\/)(\.git|\.codex\/auth\.json|\.claude\/\.credentials\.json)(\/|$)/.test(
                  path
                )
              )
            )
              throw new Error("native_credential_import_refused")
            const result = await this.worktrees.bootstrap(
              worktree,
              repo.path,
              repo.setup ? { ...repo.setup, command: undefined } : undefined
            )
            if (repo.setup?.command) {
              const checked = await hosted.command(
                worktree,
                repo.setup.command,
                false,
                30 * 60_000
              )
              if (checked.exitCode !== 0) throw new Error("hosted_setup_failed")
            }
            return result
          }
        : undefined,
      prepareEnvironmentRepositories: (assignment, root, signal) => checkoutEnvironmentRepositories(root,
        assignment.projectEnvironment!.startupRepositories!, async key => {
          const link = this.options.link
          if (!this.device.deviceId || !link.githubLease) throw new Error('Environment repository authorization unavailable')
          return (await link.githubLease(this.device.deviceId, assignment.runId, signal, key)).token
        }, signal),
      repository: assignment => this.repository(assignment),
      prepareRepository: (assignment, signal, githubEnvironment, policyReady, onRepositoryTiming) => prepareRunRepository(this.repositories,
        runPaths(this.paths.adapterState, assignment.runId).privateDir, assignment, signal, githubEnvironment, policyReady, this.options.collectCliTiming, onRepositoryTiming),
      baseRef: assignment => assignment.remoteUrl
        ? this.repositories.baseRef(assignment.remoteUrl, assignment.baseBranch)
        : Promise.resolve(assignment.baseBranch ?? 'HEAD'),
      log: this.log,
      captures: this.captureUploader,
      stallMs: this.options.stallMs,
      revalidateSkillAssignment:async assignment=>{
        const link=this.options.link
        if (!assignment.skillReceipt||!link.validateSkillReceipt||!this.device.credential) throw new Error('Current Skill receipt validation unavailable')
        if (!this.registered||!this.device.deviceId) await this.register(this.device.credential)
        return link.validateSkillReceipt(assignment.runId,assignment.skillReceipt.id)
      },
      verify: hosted
        ? (run) =>
            hosted.command(
              run.worktree,
              run.command,
              run.readOnly,
              run.timeoutMs,
              run.signal
            )
        : undefined,
      publisher: {
        snapshot: ({ worktree, repo, signal }) => snapshotTree(repo.path, worktree, undefined, signal),
        publish: async ({ runId, worktree, repo, assignment, report, tree, githubEnvironment, signal }) => {
          if (assignment.issueId === null) throw new Error('Task publication requires a task')
          return assignment.github?.branch && (assignment.github.token || assignment.mcp || githubEnvironment) ? agentPublishedReceipt({
            runId, repoPath: repo.path, worktree, tree,
            github: { ...assignment.github, runToken: assignment.mcp?.token, issueId: assignment.issueId },
            awaitingCi: Boolean(assignment.github.subscribePr && report.awaitingCi),
            privateDir: join(paths.adapterState, 'pids'),
            ...(hosted ? { hosted: true } : {}),
            env: hosted ? process.env : githubReceiptEnvironment(),
            githubEnvironment,
            signal,
          }) : publishRun({
            runId,
            repoPath: repo.path,
            worktree,
            tree,
            issueId: assignment.issueId,
            summary: report.summary,
            signal,
            gitIdentity: assignment.gitIdentity,
            pushBranch: assignment.pushBranch,
            baseBranch: assignment.remoteUrl ? await this.repositories.baseRef(assignment.remoteUrl, assignment.baseBranch) : assignment.baseBranch,
            push: (() => {
              const decision = pushDecision(runPolicy(assignment.policy))
              return {
                approved: decision.push,
                remote: repo.push?.remote ?? "origin",
                note: decision.note,
              }
            })(),
          })
        },
      },
    })
    // No session yet: resumed runs must see the socket open within the local grace.
    this.supervisor.sessionClosed()

    this.rpc = new RpcServer({
      socketPath: paths.socket,
      secret,
      hello: () => ({
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        daemonVersion: DAEMON_VERSION,
        pid: process.pid,
      }),
      handlers: this.handlers(),
      isRunActive: () => this.supervisor.activeRunIds().length > 0,
      log: this.log,
    })
    await this.rpc.listen()
    if (this.stopped) throw new Error("daemon stopped during startup")

    this.inventoryReady = this.inventory.start()
    await this.inventoryReady
    if (this.stopped) throw new Error("daemon stopped during startup")
    // A crash or kill skipped the run-end wipe; resumed runs get fresh credentials.
    sweepRunCredentials(paths.adapterState)
    // Runs survive restarts: pick up what the journal says was active.
    await this.supervisor.resumeAll()
    // The person's own logins are never read at startup. Provider quota is
    // fetched only when the desktop explicitly requests a snapshot.
    if (!hosted && this.options.quotaSource) {
      this.quota = new QuotaPoller(this.options.quotaSource, { log: this.log })
    }
    this.log.info(
      {
        data_dir: paths.dataDir,
        flavor: this.options.flavor,
        version: DAEMON_VERSION,
      },
      "daemon started"
    )
    this.startSession()
    this.refreshHarnesses()
    return this
  }

  /** The local timer and the registered device session. */
  private startSession() {
    // Local only: the lease deadline, the watchdog, rescans and held commands.
    this.localTimer = setInterval(() => this.localTick(), LOCAL_CHECK_MS)
    this.localTimer.unref?.()
    this.session = new DeviceSession({
      ticket: signal => this.sessionTicket(signal),
      open: this.options.link.openDeviceGateway?.bind(this.options.link),
      onOpen: () => this.onSessionOpen(),
      onClose: (error, opened) => this.onSessionClose(error, opened),
      onWork: () => this.sessionPass(),
      verdict: error => this.sessionVerdict(error),
      random: this.options.random,
    })
    void this.session.start()
  }

  /** Runs `work` after the server work already in flight, never alongside it. */
  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.syncing.then(work)
    this.syncing = run.catch(() => undefined)
    return run
  }

  /**
   * The next socket's ticket: waits for a credential, registers when needed,
   * then asks the server. This is the only request the session makes while
   * the socket is down, once per redial.
   */
  private async sessionTicket(signal: AbortSignal) {
    while (!this.device.credential) {
      this.server = "unregistered"
      await new Promise<void>(resolve => {
        const done = () => { this.credentialArrived.delete(done); signal.removeEventListener("abort", done); resolve() }
        this.credentialArrived.add(done)
        signal.addEventListener("abort", done, { once: true })
      })
      if (signal.aborted) throw new DeviceGatewayClosedError()
    }
    const credential = this.device.credential
    await this.serialized(async () => { if (!this.registered || !this.device.deviceId) await this.register(credential) })
    if (signal.aborted) throw new DeviceGatewayClosedError()
    const ticket = await this.options.link.deviceGateway(this.device.deviceId!, signal)
    this.armRotation(ticket.cloudCredentialExpiresAt)
    return ticket
  }

  private onSessionOpen() {
    this.sessionOpen = true
    this.reportOnOpen = true
    if (this.blocked === "gateway_required") {
      this.blocked = null
      this.log.info("the server has a device gateway again")
    }
    this.supervisor.sessionOpened()
    const { deviceId, credential } = this.device
    const { link, localResources } = this.options
    const registration = this.registration
    if (this.localAgents && this.registered && !this.stopped && deviceId && credential && registration &&
      registration.foremanModel !== undefined && localResources && link.serverUrl && link.foreman) {
      this.foreman = new DeviceForeman({
        binding: { deviceId, ownerId: registration.ownerId, serverUrl: link.serverUrl },
        model: registration.foremanModel, dataDir: this.paths.dataDir, resources: localResources, link,
        redial: error => {
          if (error instanceof SessionRejectedError) this.rejectDeviceSession(credential)
          this.session?.redial()
        },
      })
    }
    this.log.info({ device_id: this.device.deviceId }, "device session open")
  }

  private onSessionClose(error: unknown, opened: boolean) {
    const wasOpen = this.sessionOpen
    this.sessionOpen = false
    // Refresh model authority on reconnect. A closed session cannot consume work.
    if (this.foreman) this.clearRegistration(false)
    this.supervisor.sessionClosed()
    if (this.server === "online") this.server = "offline"
    if (this.stopped || this.blocked === "update_required") return
    if (wasOpen || opened) this.log.warn({ err: error }, "device session closed; redialing")
    else if (!(error instanceof ServerUnreachableError)) this.log.warn({ err: error }, "device session could not open; redialing")
  }

  /** What a lost socket means: stop for good, wait the longest, or redial with backoff. */
  private sessionVerdict(error: unknown): DeviceSessionVerdict {
    if (this.stopped) return "stop"
    if (error instanceof DaemonUpgradeRequiredError) {
      this.enterUpdateRequired(error.latest)
      return "stop"
    }
    if (error instanceof DeviceGatewayClosedError && error.code === DEVICE_GATEWAY_UPDATE_REQUIRED_CODE) {
      this.enterUpdateRequired()
      return "stop"
    }
    if (this.blocked === "update_required") return "stop"
    if (error instanceof DeviceGatewayRequiredError) {
      // A server without a gateway has no devices. Ask again slowly in case it gains one.
      if (this.blocked !== "gateway_required")
        this.log.error("the server has no device gateway, so this device cannot work with it; retrying every 30 s")
      this.blocked = "gateway_required"
      this.server = "offline"
      return "slow"
    }
    if (error instanceof SessionRejectedError) this.rejectDeviceSession(this.device.credential)
    return "redial"
  }

  /**
   * One pass on open or on a push. A failure the server caused closes the
   * socket and the redial retries it; a refused session closes it until
   * someone signs in again.
   */
  private async sessionPass() {
    const failure = await this.serialized(() => this.syncPass())
    if (failure instanceof ServerUnreachableError || failure instanceof SessionRejectedError) throw failure
  }

  /**
   * Terminal until the daemon is updated (decision 2026-11-17-2215): a 426
   * from any route or a gateway close 4001. Stops dialing and claiming; a
   * managed install updates itself as soon as no run is left.
   */
  private enterUpdateRequired(latest?: string) {
    if (this.blocked === "update_required") {
      if (latest && !this.requiredVersion) void this.findRequiredUpdate(latest)
      return
    }
    this.blocked = "update_required"
    this.server = "offline"
    this.sessionOpen = false
    if (this.foreman) this.clearRegistration()
    this.supervisor?.sessionClosed()
    this.log.error({ version: DAEMON_VERSION, latest: latest ?? null },
      "this daemon is too old for the server and stopped connecting; update it (npm install -g @aspectlylabs/mikka@latest, or update Mikka Desktop)")
    void this.session?.stop()
    void this.findRequiredUpdate(latest)
  }

  /** A managed install learns the release to install: from the refusal, else from npm (the server no longer answers this daemon). */
  private async findRequiredUpdate(latest: string | undefined) {
    const runtime = this.options.autoUpdate
    if (!runtime) {
      this.log.error("automatic updates are off for this daemon; update it by hand")
      return
    }
    const version = latest ?? await runtime.latest?.().catch(() => undefined)
    if (!newerStableVersion(version, DAEMON_VERSION)) {
      this.log.error({ latest: version ?? null }, "no newer daemon release is known; update it by hand")
      return
    }
    this.requiredVersion = version
    this.log.warn({ version }, "installing the required daemon update once no run is active")
    this.learnRelease(version)
    this.checkAutoUpdate()
  }

  /** Local only: nothing here sends a request unless something changed and the session is open. */
  private localTick() {
    if (this.stopped) return
    this.supervisor.check()
    this.refreshHarnesses()
    if (this.requiredVersion) this.offerUpdate(this.requiredVersion)
    this.checkAutoUpdate()
    // A held device command runs once its wait is over (no run left, or idle).
    const held = this.heldDeviceCommand
    if (held && this.sessionOpen && !this.heldCommandPass && (held.kind === "uninstall" ? this.supervisor.activeRunIds().length === 0 : this.maintenanceIdle()))
      this.heldCommandPass = this.syncWithServer().finally(() => { this.heldCommandPass = null })
    const save = this.options.link.checkpointRun?.bind(this.options.link)
    if (save && this.sessionOpen && this.registered && !this.checkpointScan && Date.now() - this.lastCheckpointScan >= CHECKPOINT_SCAN_MS) {
      this.lastCheckpointScan = Date.now()
      this.checkpointScan = this.supervisor.saveCheckpoints(save)
        .catch((err: unknown) => { this.log.warn({ err }, "checkpoint save failed") })
        .finally(() => { this.checkpointScan = null })
    }
  }

  /**
   * One timer at the cloud worker's token expiry minus an hour: the next
   * report asks for the next token. A deadline, not a poll.
   */
  private armRotation(expiresAt: string | undefined) {
    if (!expiresAt || !this.options.cloudComputer || this.stopped) return
    const at = Date.parse(expiresAt) - CLOUD_CREDENTIAL_ROTATE_BEFORE_MS
    if (!Number.isFinite(at)) return
    if (this.rotationTimer) clearTimeout(this.rotationTimer)
    const fire = () => {
      if (Date.now() < at) { this.rotationTimer = setTimeout(fire, Math.min(at - Date.now(), MAX_TIMER_MS)); this.rotationTimer.unref(); return }
      this.rotationTimer = null
      this.rotationDue = true
      void this.reportNow(true)
    }
    this.rotationTimer = setTimeout(fire, Math.min(Math.max(0, at - Date.now()), MAX_TIMER_MS))
    this.rotationTimer.unref()
  }

  /** Sends a report now when something changed (or a rotation is due), between passes. */
  private reportNow(rotation = false): Promise<void> {
    if (this.stopped || this.blocked === "update_required" || (!this.sessionOpen && !rotation)) return Promise.resolve()
    return this.serialized(async () => {
      const credential = this.device.credential
      const deviceId = this.device.deviceId
      if (!credential || !deviceId || !this.registered) return
      const result = await this.sendReport(deviceId, credential)
      if (result?.deviceCommands?.length && this.sessionOpen) void this.syncWithServer()
    }).catch((err: unknown) => {
      if (!(err instanceof ServerUnreachableError)) this.log.warn({ err }, "device report failed")
    })
  }

  /** What the report says now; only a change (or a new socket) sends it. */
  private async reportFields(): Promise<DeviceReport> {
    const quotas = this.quota?.snapshot().quotas
    return {
      completedDeviceCommands: this.device.completedDeviceCommands ?? [],
      failedDeviceCommands: this.device.failedDeviceCommands ?? [],
      harnesses: this.inventory.harnesses,
      computerUse: { installed: Boolean(this.localComputerDriver), version: this.localComputerDriver?.version ?? null },
      runner: this.inventory.runner,
      ...(this.deviceType ? { deviceType: this.deviceType } : {}),
      worktreeDiskBytes: await this.worktrees.diskUsage(),
      ...(quotas ? { quotas } : {}),
      ...(this.options.autoUpdate ? { updateFailure: reportedUpdateFailure(this.updateStateFile, DAEMON_VERSION) } : {}),
    }
  }

  /** Sends the report when it changed, after a socket opened, or with a due rotation; applies the answer. */
  private async sendReport(deviceId: string, credential: string): Promise<DeviceReportResult | undefined> {
    const fields = await this.reportFields()
    const key = JSON.stringify(fields)
    if (!this.reportOnOpen && !this.rotationDue && key === this.lastReport) return undefined
    const rotation = this.rotationDue
    const result = await this.options.link.report(deviceId, { ...fields, ...(rotation ? { rotateCloudCredential: true as const } : {}) })
    this.lastReport = key
    this.reportOnOpen = false
    await this.applyReportResult(result, credential, rotation)
    return result
  }

  private async applyReportResult(result: DeviceReportResult, credential: string, rotation: boolean) {
    this.learnRelease(result.daemonVersions?.latest)
    this.checkAutoUpdate()
    this.holdDeviceCommands(result.deviceCommands ?? [])
    if (this.options.cloudComputer && result.cloudCredential && this.device.credential === credential) {
      // Persist, then switch the link at once: the old token ends within the hour.
      this.saveDevice({ credential: result.cloudCredential })
      this.revokeLocalComputerGrants()
      this.registered = false
      this.rotationDue = false
      await this.register(result.cloudCredential)
    } else if (rotation && !result.cloudCredential) {
      this.log.warn("the server named no next cloud token; asking again on the next session")
    }
    this.armRotation(result.cloudCredentialExpiresAt)
  }

  /** A device command from the server waits here until the next pass runs it. */
  private holdDeviceCommands(commands: readonly DeviceManagementCommand[]) {
    for (const command of commands) {
      if (this.device.completedDeviceCommands?.includes(command.id) || this.device.failedDeviceCommands?.some(failure => failure.id === command.id)) continue
      if (this.heldDeviceCommand?.id === command.id) continue
      this.heldDeviceCommand ??= command
    }
  }

  /**
   * Runs the held device command when it can run. Uninstall drains: it waits
   * for the runs to end (the local timer passes again), confirms its receipt
   * and stops the daemon. Returns true when the pass should end here.
   */
  private async runHeldDeviceCommand(deviceId: string, credential: string): Promise<boolean> {
    const command = this.heldDeviceCommand
    if (!command) return false
    if (this.device.completedDeviceCommands?.includes(command.id) || this.device.failedDeviceCommands?.some(failure => failure.id === command.id)) {
      this.heldDeviceCommand = undefined
      return false
    }
    if (command.kind === 'uninstall') {
      // Draining takes no new run; the runs still going keep reading their stops and messages.
      this.draining = true
      if (this.supervisor.activeRunIds().length > 0) return false
      this.heldDeviceCommand = undefined
      this.saveDevice({ completedDeviceCommands: [command.id], failedDeviceCommands: [] })
      try {
        await this.sendReport(deviceId, credential)
      } catch {
        // Receipt was persisted locally. The server's fixed expiry covers a lost response.
        this.log.warn('Could not confirm uninstall receipt')
      }
      // Stop outside the current pass: stop() waits for it.
      setImmediate(() => { void this.stop().then(() => uninstallService(() => {
        this.saveDevice({ credential: undefined })
        rmSync(this.paths.secret, { force: true })
      })).catch(() => { this.options.onDrained?.() }) })
      return true
    }
    if (command.kind !== 'redetect' && !this.maintenanceIdle()) return false
    this.heldDeviceCommand = undefined
    try {
      if (command.kind === 'redetect') {
        await this.inventory.refresh("redetect")
        this.saveDevice({ completedDeviceCommands: [command.id], failedDeviceCommands: [] })
        await this.sendReport(deviceId, credential)
      } else {
        if (command.kind === 'update' && this.ownServer) throw new Error('Automatic updates unavailable')
        this.startMaintenance(async () => {
          await restartService(command.kind === 'update', () => {
            if (this.stopped) throw new Error('Daemon stopped during update')
            this.saveDevice({ completedDeviceCommands: [command.id], failedDeviceCommands: [] })
          }, undefined, () => !this.stopped)
        }, () => {
          this.saveDevice({ completedDeviceCommands: [], failedDeviceCommands: [{ id: command.id, error: 'Device command failed; check daemon service logs.' }] })
          void this.reportNow()
        })
      }
    } catch (err) {
      if (err instanceof ServerUnreachableError) throw err
      // Do not leak npm output or host details through the management API.
      this.saveDevice({ completedDeviceCommands: [], failedDeviceCommands: [{ id: command.id, error: 'Device command failed; check daemon service logs.' }] })
      this.log.warn({ command_id: command.id, err }, 'Device command failed')
    }
    return false
  }

  /** Discovery stays on the selected device and sends one bounded receipt. */
  private answerMcpChecks(deviceId: string, commands: readonly McpDeviceCheckCommand[]) {
    for (const command of commands) {
      if (this.stopped || this.mcpChecks.has(command.id) || this.completedMcpChecks.has(command.id)) continue
      const work = (async () => {
        const { checkStdioMcp } = await import('./mcp-check')
        const receipt = await checkStdioMcp(command, this.lifetime.signal)
        if (this.stopped) return
        const result = await this.options.link.report(deviceId, { mcpChecks: [receipt] })
        this.holdDeviceCommands(result.deviceCommands ?? [])
        this.completedMcpChecks.add(command.id)
        if (this.completedMcpChecks.size > 64) this.completedMcpChecks.delete(this.completedMcpChecks.values().next().value!)
      })().catch(() => {
        // Neither SDK errors nor command output/credentials enter daemon logs.
        this.log.warn({ check_id: command.id }, 'MCP check receipt unavailable; next work push may retry')
      }).finally(() => { this.mcpChecks.delete(command.id) })
      this.mcpChecks.set(command.id, work)
    }
  }

  /** One read after a push, or right after the socket opens. */
  private async pullSignaledWork(deviceId: string, signal: AbortSignal) {
    const failedClaims = [...this.queuedClaims].flatMap(([id, state]) => state === "failed" ? [id] : [])
    const pendingAtRead = this.pendingQueueClaims()
    const skipRuns = [...failedClaims, ...this.refusedRuns, ...this.stopping, ...this.ended].slice(0, COMMANDS_MAX_SKIP)
    const response = await this.options.link.fetchCommands(deviceId, {
      signal,
      workspaceSkip: [...this.workspaceReads],
      skipRuns,
      updates: { daemonLatest: this.knownLatest ?? DAEMON_VERSION },
    })
    if (this.stopped || signal.aborted) return
    if (response.foreman !== undefined) this.foreman?.sync(response.foreman)
    const { workspaceRequests, mcpChecks, daemonVersions, deviceCommands, commands, queuedRuns } = response
    if (workspaceRequests?.length) this.answerWorkspaceRequests(deviceId, workspaceRequests)
    if (mcpChecks?.length) this.answerMcpChecks(deviceId, mcpChecks)
    if (daemonVersions || deviceCommands?.length) {
      this.learnRelease(daemonVersions?.latest)
      this.checkAutoUpdate()
      this.holdDeviceCommands(deviceCommands ?? [])
    }
    await this.applyCommands(commands)
    if (queuedRuns?.length) this.claimQueued(this.unreservedOffers(queuedRuns, pendingAtRead))
    // Confirm delivery, retaining IDs on failure so the next read retries without redelivery.
    while ((this.unacked.size > 0 || this.refusedSteers.size > 0) && !signal.aborted) {
      const ids = [...this.unacked].slice(0, 500)
      const refused = [...this.refusedSteers].slice(0, 500)
      if (refused.length) await this.options.link.ackCommands(deviceId, ids, refused)
      else await this.options.link.ackCommands(deviceId, ids)
      for (const id of ids) this.unacked.delete(id)
      for (const id of refused) this.refusedSteers.delete(id)
    }
  }

  private pendingQueueClaims() {
    return [...this.queuedClaims].flatMap(([runId, state]) => state === "claiming" ? [runId] : [])
  }

  private unreservedOffers(offered: string[], pendingAtRead: string[]) {
    const pending = new Set([...pendingAtRead, ...this.pendingQueueClaims()])
    const candidates = offered.filter(runId => !pending.has(runId))
    const available = Math.max(0, offered.length - pending.size)
    if (available < candidates.length) {
      let settled = false
      for (const runId of pending) {
        if (this.queuedClaims.get(runId) === "claiming") this.deferredQueueClaims.add(runId)
        else settled = true
      }
      if (settled) void this.syncWithServer()
    }
    return candidates.slice(0, available)
  }

  private recheckDeferredOffers(runId: string) {
    if (this.deferredQueueClaims.delete(runId)) void this.syncWithServer()
  }

  /** Starts claiming the reported queued runs; true when any claim began. */
  private claimQueued(runIds: string[]): boolean {
    let started = false
    for (const runId of runIds) {
      if (this.draining || this.updating || this.stopped || this.blocked) break
      if (this.queuedClaims.has(runId) || this.refusedRuns.has(runId) || this.journal.get(runId)) continue
      this.queuedClaims.set(runId, "claiming")
      started = true
      void this.claimAndStart(runId).then(
        () => {
          if (this.initialRepositorySync?.runId === runId) this.initialRepositorySync.received?.()
          this.queuedClaims.delete(runId)
          this.recheckDeferredOffers(runId)
        },
        (error: unknown) => {
          if (this.initialRepositorySync?.runId === runId) this.initialRepositorySync.received?.()
          this.queuedClaims.set(runId, "failed")
          // The server has no open session for this device: redial, and the reopened socket claims again.
          if (error instanceof DeviceSessionRequiredError) { this.deferredQueueClaims.delete(runId); this.session?.redial(); return }
          this.log.warn({ run_id: runId, err: error }, "could not start run")
          this.recheckDeferredOffers(runId)
        }
      )
    }
    return started
  }

  private answerWorkspaceRequests(deviceId: string, requests: WorkspaceReadCommand[]) {
    const answer = this.options.link.answerWorkspaceRead
    if (!answer || this.stopped) return
    for (const request of requests) {
      if (this.workspaceReads.has(request.id)) continue
      this.workspaceReads.add(request.id)
      const reading = this.workspaceReads.size > 4
        ? Promise.resolve({ result: { ok: false as const, code: 'workspace_limit_exceeded' as const }, files: [] })
        : Promise.resolve().then(() => {
          const entry = this.journal.get(request.identity.runId)
          if (request.request.kind === 'diff_snapshot' || request.request.kind === 'diff_file') {
            if (!entry) return { result: { ok: false as const, code: 'workspace_checkout_unavailable' as const }, files: [] }
            return readWorkspaceDiffReceipt(request, entry, this.repository(entry.assignment).path)
          }
          if (request.request.kind.startsWith('git_') || request.request.kind.startsWith('file_')) {
            if (!entry) return { result: { ok: false as const, code: 'workspace_checkout_unavailable' as const }, files: [] }
            return handleWorkspaceGitRequest(request, entry, this.repository(entry.assignment).path)
          }
          return readWorkspaceReceipt(request, entry)
        })
      // Stop commands keep their existing independent path while bounded file
      // IO runs. Neither content nor absolute paths enter the daemon logs.
      void reading.then(receipt => answer.call(this.options.link, deviceId, request.id, receipt, { expiresAt: request.expiresAt, signal: this.lifetime.signal }))
        .catch(() => { this.log.warn({ request_id: request.id }, 'workspace read delivery failed') })
        .finally(() => this.workspaceReads.delete(request.id))
    }
  }

  private async applyCommands(commands: RunCommand[]): Promise<void> {
    for (const command of commands) {
      const entry = this.journal.get(command.runId)
      // Not a run of this daemon (yet), or one that already ended.
      if (!entry) continue
      if (command.kind === "steer") {
        const id = command.messageId
        const prior = entry.steerReceipts?.[id]
        if (prior === "accepted") { this.unacked.add(id); continue }
        if (prior || isTerminalRunState(entry.state)) { this.refusedSteers.add(id); continue }
        // Commit the attempt before the external call. The previous turn may
        // have ended while the daemon was disconnected. Never send it again.
        const record = (outcome: "starting" | "accepted" | "refused") => this.journal.update(command.runId,
          { steerReceipts: { ...this.journal.get(command.runId)?.steerReceipts, [id]: outcome } })
        record("starting")
        try {
          await this.supervisor.send(command.runId, command.text, { mode: "steer", inputContext: command.inputContext })
          record("accepted")
          this.unacked.add(id)
        } catch {
          record("refused")
          this.refusedSteers.add(id)
        }
        continue
      }
      if (isTerminalRunState(entry.state)) {
        // The server cancelled a run this daemon had parked on a question:
        // nothing runs there, so its leftovers can go.
        if (command.kind === "stop")
          void this.supervisor.discardIfEmpty(command.runId, command.runId)
        this.ended.add(command.runId)
        // Only the latest matter: the server soon has their end too.
        for (const old of this.ended) {
          if (this.ended.size <= COMMANDS_MAX_SKIP / 2) break
          this.ended.delete(old)
        }
        continue
      }
      if (command.kind === "stop") {
        if (this.stopping.has(command.runId)) continue
        this.stopping.add(command.runId)
        this.log.info({ run_id: command.runId }, "stop requested; cancelling")
        void this.supervisor
          .cancel(command.runId)
          .catch((err: unknown) =>
            this.log.warn({ run_id: command.runId, err }, "cancel failed")
          )
          .finally(() => this.stopping.delete(command.runId))
        continue
      }
      if (command.kind === "answer") {
        if (!this.stopping.has(command.runId)) this.supervisor.answer(command.runId, command.answer)
        continue
      }
      if (command.kind === 'pause_goal') {
        if (this.stopping.has(command.runId) || this.pausingGoals.has(command.runId)) continue
        this.pausingGoals.add(command.runId)
        void this.supervisor.pauseGoal(command.runId, command.goalId)
          .catch((error: unknown) => this.log.warn({ run_id: command.runId, error: error instanceof Error ? error.name : 'unknown' }, 'Could not pause the Goal'))
          .finally(() => this.pausingGoals.delete(command.runId))
        continue
      }
      if (command.kind === 'mailbox_notice') {
        if (this.stopping.has(command.runId)) continue
        const ids = command.messageIds.filter(id => !this.unacked.has(id))
        if (!ids.length) continue
        try {
          await this.supervisor.notifyMailbox(command.runId, ids)
          for (const id of ids) this.unacked.add(id)
          this.log.info({ run_id: command.runId, count: ids.length }, 'mailbox notice handed to the agent')
        } catch (error) {
          if (!(error instanceof RunNotFoundError)) this.log.warn({ run_id: command.runId, err: error }, 'could not notify the agent mailbox')
        }
        continue
      }
      if (command.kind === "compact") {
        if (this.stopping.has(command.runId) || this.unacked.has(command.messageId)) continue
        try {
          await this.supervisor.compact(command.runId, command.instructions)
          this.unacked.add(command.messageId)
          this.log.info(
            { run_id: command.runId, message_id: command.messageId },
            "compact handed to the agent"
          )
        } catch (error) {
          if (!(error instanceof RunNotFoundError))
            this.log.warn(
              { run_id: command.runId, err: error },
              "could not compact the agent session"
            )
        }
        continue
      }
      if (this.unacked.has(command.messageId)) continue
      try {
        const { inputContext, clientComposed, slashCommand } = command
        await this.supervisor.send(command.runId, command.text, { inputContext, clientComposed, slashCommand })
        this.unacked.add(command.messageId)
        this.log.info(
          { run_id: command.runId, message_id: command.messageId },
          "message handed to the agent"
        )
      } catch (error) {
        // No session yet (still preparing): it comes back on the next poll.
        if (!(error instanceof RunNotFoundError))
          this.log.warn(
            { run_id: command.runId, err: error },
            "could not hand the message to the agent"
          )
      }
    }
  }

  private refreshHarnesses() {
    if (this.options.link.serverUrl && !this.device.credential) return
    void this.inventory.refresh("scheduled")?.then(changed => {
      if (changed) return this.reportNow()
    }).catch((err: unknown) => { this.log.warn({ err }, "harness refresh failed") })
  }

  private localComputerFor(runId: string) {
    const assignment = this.journal.get(runId)?.assignment
    if (!assignment?.localComputer || assignment.computer || !assignment.policy?.permissions.computer_use) return undefined
    return localComputerMcp({
      broker: this.localComputerBroker, runId,
      permission: decide('computer_use', { policy: assignment.policy }), readOnly: assignment.policy.readOnly,
      proxyPath: fileURLToPath(new URL('./computer/proxy.mjs', import.meta.url)), nodeBinary: process.execPath,
    })
  }

  private revokeLocalComputerGrants() {
    if (!this.localComputerBroker) return
    for (const entry of this.journal.all()) this.localComputerBroker.spec(entry.assignment.runId, 'deny')
  }

  /** Another process took the data dir: stop runs (journaled) and exit. */
  private onLockCompromised(error: Error) {
    this.log.error({ err: error }, "daemon lock compromised; stopping")
    this.releaseLock = null
    void this.stop().finally(() => this.options.onLockLost?.(error))
  }

  private ensureSecret(): string {
    if (existsSync(this.paths.secret)) {
      return readFileSync(this.paths.secret, "utf8").trim()
    }
    const secret = randomBytes(32).toString("hex")
    writeFileAtomic(this.paths.secret, `${secret}\n`)
    return secret
  }

  private saveDevice(patch: Partial<DeviceFile>) {
    this.device = { ...this.device, ...patch }
    writeJsonAtomic(this.paths.device, this.device)
    const snapshotError = writeDeviceStatusSnapshot(this.paths.deviceStatus, this.device)
    if (snapshotError) this.log.warn({ err: snapshotError }, "device status snapshot write failed")
  }

  private async register(credential: string) {
    const { workspaceId, deviceId: knownDeviceId, ownerId: loginOwner } = this.device
    const changed = () => this.stopped || this.device.credential !== credential || this.device.workspaceId !== workspaceId ||
      this.device.deviceId !== knownDeviceId || this.device.ownerId !== loginOwner
    await this.closingForeman
    this.deviceType ??= process.env.MIKKA_DEVICE_TYPE === "server" ? "server" : process.env.MIKKA_DEVICE_TYPE === "laptop" ? "laptop" : await detectDeviceType()
    if (changed()) throw new Error('Device session changed before registration')
    const { deviceId, tracing, ownerId, foremanModel } = await daemonTracer.span("daemon.registration", {}, async () => this.options.link.registerDevice(
      credential,
      {
        name: hostname(),
        hostname: hostname(),
        platform: platform(),
        arch: arch(),
        daemonVersion: DAEMON_VERSION,
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        deviceType: this.deviceType,
        harnesses: this.inventory.harnesses,
        computerUse: { installed: Boolean(this.localComputerDriver), version: this.localComputerDriver?.version ?? null },
        runner: this.inventory.runner,
        ...(workspaceId
          ? { workspaceId }
          : {}),
      },
      knownDeviceId
    ), { traceContext: this.registrationTraceContext })
    // A late registration must not restore the session replaced over RPC.
    if (changed()) throw new Error('Device session changed during registration')
    const serverUrl = this.options.link.serverUrl
    const expected = this.options.expectedOwnerId ?? this.device.ownerId
    if (serverUrl && !this.options.hostedSubscriptions && expected && ownerId !== expected) throw new SessionRejectedError()
    this.registration = ownerId ? { ownerId, foremanModel } : undefined
    if (deviceId !== this.device.deviceId || (ownerId && this.device.ownerId !== ownerId)) {
      this.saveDevice({ deviceId, ownerId, serverUrl })
      this.log.info({ device_id: deviceId }, "device registered")
    }
    // Only Mikka's own daemon operations; the server sends the settings (docs/operations/tracing.md, "Daemon").
    if (!this.stopped) daemonTracer.configure(this.ownServer ? undefined : tracing, { version: DAEMON_VERSION })
    this.registered = true
    if (this.options.hostedSubscriptions && !this.stopped) this.options.taskRegistered?.()
    if (this.options.hostedSubscriptions && this.options.e2bContainerRuntime && workspaceId && !this.stopped) {
      try { writeCloudRegistration(this.paths.dataDir, deviceId, workspaceId, credential) }
      catch { this.log.warn({ event: 'cloud_registration_notice_failed' }, 'Cloud registration notification unavailable') }
    }
  }

  /**
   * One pass of the server link; safe to call any time. The session runs one
   * on every socket open and every push. Passes run one after another:
   * overlapping ones would register two devices, or let an older pass's repo
   * list overwrite a newer one.
   */
  syncWithServer(): Promise<void> {
    return this.serialized(() => this.syncPass()).then(() => undefined)
  }

  /** Returns what made the pass fail, if anything; the session redials on a server failure. */
  private async syncPass(): Promise<unknown> {
    if (this.stopped || this.blocked === "update_required") return undefined
    this.checkAutoUpdate()
    const { link } = this.options
    const { credential, workspaceId } = this.device
    if (!credential) {
      this.server = "unregistered"
      return undefined
    }
    const initialRunId = this.initialRunHint
    let resolveRepositories: (() => void) | undefined, rejectRepositories: ((error: unknown) => void) | undefined
    const repositoriesReady = initialRunId ? new Promise<void>((resolve, reject) => {
      resolveRepositories = resolve; rejectRepositories = reject
    }) : undefined
    if (initialRunId && repositoriesReady) {
      let received: ((repo?: DeviceRepo) => void) | undefined
      const repository = this.options.hostedSubscriptions && this.options.e2bContainerRuntime && this.journal.all().length === 0
        ? new Promise<DeviceRepo | undefined>(resolve => { received = resolve }) : undefined
      this.initialRepositorySync = { runId: initialRunId, ready: repositoriesReady, repository, received }
      // A failed sync may settle before the claim response. The claim still
      // observes this same rejection before any repository or CLI effects.
      void repositoriesReady.catch(() => undefined)
    }
    try {
      // Once per start: refreshes version and harnesses, and keeps the id
      // (and the runs pinned to it) across restarts and re-logins.
      if (!this.registered || !this.device.deviceId) {
        await this.register(credential)
      }
      const deviceId = this.device.deviceId as string
      if (initialRunId) {
        this.initialRunHint = undefined
        if (!this.claimQueued([initialRunId])) this.initialRepositorySync?.received?.()
      }
      // Once per socket, and whenever something changed since the last one.
      // First: a removed device's report still receives its uninstall, which
      // runs before a commands read could refuse the session.
      await this.sendReport(deviceId, credential)
      if (await this.runHeldDeviceCommand(deviceId, credential)) return undefined
      // Messages, stops, workspace reads, queued runs and device commands.
      await this.pullSignaledWork(deviceId, this.lifetime.signal)
      if (await this.runHeldDeviceCommand(deviceId, credential)) return undefined
      // A complete claim projection replaces only this initial discovery.
      // Commands, the report and device commands remain above.
      const initialRepository = await this.initialRepositorySync?.repository
      this.saveDevice({ repos: initialRepository ? [initialRepository] : await link.listRepos(deviceId) })
      resolveRepositories?.()
      this.server = "online"
      await this.outbox.flushAll()
      // Resume only reservations already made while a run was live. Do not
      // hold the pass or recreate uploads after a run has ended.
      for (const entry of this.journal.all()) if (isTerminalRunState(entry.state)) void this.captureUploader.flush(entry.assignment.runId, true)
      if (!this.draining && !this.updating && !this.stopped && !this.blocked) {
        // A receipted run blocked while offline may resume only after its
        // server authorization is available; no second recovery scheduler.
        await this.supervisor.resumeAll(true)
        // Claims that failed after a commands read reported them are retried here.
        for (const [runId, state] of this.queuedClaims) if (state === "failed") this.queuedClaims.delete(runId)
        const skip = new Set([...this.queuedClaims.keys(), ...this.refusedRuns].slice(0, COMMANDS_MAX_SKIP))
        while (true) {
          const pendingAtRead = this.pendingQueueClaims()
          const offered = this.unreservedOffers((await link.pendingRuns(deviceId, [...skip])).filter(runId => !skip.has(runId)), pendingAtRead)
          if (!offered.length) break
          let retry = false
          for (const runId of offered) {
            skip.add(runId)
            if (this.refusedRuns.has(runId) || this.queuedClaims.has(runId)) { retry = true; continue }
            try { await this.claimAndStart(runId) }
            catch (error) {
              // No open session on the server: this pass ends and the socket is redialed.
              if (error instanceof DeviceSessionRequiredError || error instanceof DaemonUpgradeRequiredError) throw error
              this.log.warn({ run_id: runId, err: error }, "could not start run")
              retry = true
            }
          }
          if (!retry || skip.size >= COMMANDS_MAX_SKIP) break
        }
      }
      await this.pruneWorktrees()
      await this.sweepEmptyRuns()
      return undefined
    } catch (error) {
      rejectRepositories?.(error)
      if (this.device.credential !== credential || this.device.workspaceId !== workspaceId) return undefined
      this.server = "offline"
      if (error instanceof DaemonUpgradeRequiredError) {
        this.enterUpdateRequired(error.latest)
      } else if (error instanceof SessionRejectedError) {
        if (await this.collectUninstall(credential)) return undefined
        this.rejectDeviceSession(credential)
      } else if (!(error instanceof ServerUnreachableError)) {
        this.log.error({ err: error }, "server sync failed")
      }
      return error
    } finally {
      // Early exits (including uninstall) cannot release a claim with missing
      // setup/copyFiles. Already-resolved/rejected promises remain unchanged.
      rejectRepositories?.(new ServerUnreachableError("Initial repository sync unavailable"))
      if (this.initialRepositorySync?.ready === repositoriesReady) this.initialRepositorySync = undefined
    }
  }

  /**
   * A removed device's credential reaches only its report, which carries its
   * uninstall (decision 2026-11-17-2215). A push can arrive with nothing
   * changed to report, so before giving the session up, ask the report once.
   * True when an uninstall is now held: it runs here or, while runs drain,
   * from the local timer.
   */
  private async collectUninstall(credential: string): Promise<boolean> {
    const deviceId = this.device.deviceId
    if (!deviceId || this.device.credential !== credential) return false
    try {
      this.reportOnOpen = true
      await this.sendReport(deviceId, credential)
    } catch {
      return false
    }
    if (this.heldDeviceCommand?.kind !== "uninstall") return false
    await this.runHeldDeviceCommand(deviceId, credential)
    return true
  }

  private clearRegistration(forgetCredential = true) {
    this.registered = false
    this.registration = undefined
    if (forgetCredential) this.options.link.clearCredential?.()
    if (this.foreman) {
      this.closingForeman = this.foreman.close()
      this.foreman = undefined
    }
  }

  /** A refused credential stops its local work as well as the session until
   * someone signs in again. The supervisor cancels immediately and applies
   * its bounded CLI kill grace. */
  private rejectDeviceSession(credential: string | undefined) {
    // An old in-flight request cannot sign out a newly connected credential.
    if (!credential || this.device.credential !== credential) return
    this.server = "unregistered"
    this.revokeLocalComputerGrants()
    this.clearRegistration()
    this.saveDevice({ credential: undefined })
    for (const runId of this.supervisor?.activeRunIds() ?? []) {
      void this.supervisor.cancel(runId).catch(() => this.log.warn({ run_id: runId }, 'could not stop revoked session'))
    }
    this.log.warn("server refused the device session; sign in again")
  }

  private async claimAndStart(runId: string) {
    if (this.draining || this.updating || this.stopped) {
      throw new DaemonError(DAEMON_RPC_ERRORS.draining, "Daemon is draining")
    }
    // A daemon that must update, or a server without a gateway, takes no work.
    if (this.blocked === "update_required") throw new DaemonUpgradeRequiredError(this.requiredVersion)
    if (this.blocked === "gateway_required") throw new DeviceGatewayRequiredError()
    const existing = this.claims.get(runId)
    if (existing) return await existing
    const claim = this.claimAndStartInternal(runId)
    this.claims.set(runId, claim)
    try { return await claim }
    finally { this.claims.delete(runId) }
  }

  private async claimAndStartInternal(runId: string) {
    const deviceId = this.device.deviceId
    if (!deviceId) throw new ServerUnreachableError("device not registered")
    const credential = this.device.credential
    const workspaceId = this.device.workspaceId
    if (!isSafeId(runId)) return this.refuseRun(runId)
    const existing = this.journal.get(runId)
    if (existing) return this.supervisor.summary(existing)
    const initialSync = this.initialRepositorySync?.runId === runId ? this.initialRepositorySync : undefined
    const repositoriesReady = initialSync?.ready
    let assignment: RunAssignment
    try { assignment = await daemonTracer.span("daemon.run.lease", { "mikka.run.id_hash": runIdHash(runId) }, async span => {
      const claimed = await this.options.link.claimRun(deviceId, runId, this.lifetime.signal, initialSync?.received ? { initialRepository: true } : undefined)
      span.set("mikka.harness", claimed.harness)
      return claimed
    }, { root: true }) }
    catch (error) { initialSync?.received?.(); throw error }
    // The link has parsed the optional projection. It belongs only to this fresh claim.
    const { repo, ...runAssignment } = assignment
    initialSync?.received?.(repo && assignment.runId === runId && assignment.deviceId === deviceId &&
      !assignment.continuesRunId && !assignment.resumeFrom && !assignment.resumeSessionId && !assignment.requireSessionResume && !assignment.requireWorktreeContinuation &&
      assignment.remoteUrl && repo.repoId === assignment.repoId && repo.remoteUrl === assignment.remoteUrl
      ? repo : undefined)
    if (assignment.runId !== runId) return this.refuseRun(runId)
    if (repositoriesReady) await repositoriesReady
    // A hosted workspace can be registered after this daemon starts. Resolve
    // that server-owned registration before the synchronous repository check.
    if (this.usesHostedWorkspace(assignment) && !this.device.repos?.some(repo => repo.repoId === assignment.repoId))
      this.saveDevice({ repos: await this.options.link.listRepos(deviceId) })
    if (assignment.expectedRepoRemote) {
      let matches = false
      if (assignment.remoteUrl) {
        // Local runs execute only in the daemon-owned cache. Compare the
        // authorized URLs; prepareRepository fixes that cache's origin before
        // any worktree or child process starts. A user's checkout is irrelevant.
        try {
          const options = { allowFile: daemonTestMode(process.env) }
          matches = normalizeRepository(assignment.remoteUrl, options).key ===
            normalizeRepository(assignment.expectedRepoRemote, options).key
        } catch { /* Invalid or unsupported identities fail closed. */ }
      } else if (this.usesHostedWorkspace(assignment)) {
        // Hosted subscriptions retain their isolated, registered workspace.
        const repo = this.device.repos?.find(item => item.repoId === assignment.repoId)
        matches = Boolean(repo && await verifyExpectedOrigin(repo.path, assignment.expectedRepoRemote))
      }
      if (!matches) {
        const message = "Repository origin does not match the approved repository"
        const error = new DaemonError(DAEMON_RPC_ERRORS.unauthorized, message)
        await this.options.link.completeRun(runId, { stopReason: "error", report: baseReport(message), failureDetails: captureRunFailure(error, { runId, appVersion: DAEMON_VERSION, sensitiveText: sensitiveRunInput(assignment) }) })
        throw error
      }
    }
    if (assignment.computer && (!this.cloudComputerBroker || !cloudComputerGrantMatches(assignment, runId, deviceId))) throw new Error('Cloud computer runtime unavailable')
    // A response may arrive after shutdown began, including while repository
    // validation awaited I/O. Its server lease can expire; never launch it.
    if (this.stopped) throw new DaemonError(DAEMON_RPC_ERRORS.draining, "Daemon is draining")
    if (this.device.deviceId !== deviceId || this.device.credential !== credential || this.device.workspaceId !== workspaceId)
      throw new ServerUnreachableError('Device session changed while claiming run')
    return await this.supervisor.start(runAssignment)
  }

  /**
   * A run id that could escape the daemon's dirs never reaches the
   * worktree, outbox or branch code. It cannot use the outbox (keyed by run
   * id), so the error completion goes straight to the server, once.
   */
  private async refuseRun(runId: string): Promise<never> {
    const error = new InvalidIdError(
      `Refusing run id ${JSON.stringify(runId)}: only letters, digits, "_" and "-" (1-64 characters)`,
      { runId }
    )
    if (!this.refusedRuns.has(runId)) {
      this.refusedRuns.add(runId)
      this.log.error({ run_id: runId }, "refusing unsafe run id")
      await this.options.link
        .completeRun(runId, {
          stopReason: "error",
          report: baseReport(error.message),
          failureDetails: captureRunFailure(error, { runId, appVersion: DAEMON_VERSION }),
        })
        .catch((err: unknown) =>
          this.log.warn({ run_id: runId, err }, "could not report refused run")
        )
    }
    throw error
  }

  /** Set once the history has been swept for empty ended runs. */
  private swept = false

  /**
   * Once per start: removes the worktrees and branches that cancelled or
   * failed runs left empty before they were cleaned up on their own. A
   * worktree shared by several runs goes when all of them are done.
   */
  private async sweepEmptyRuns() {
    if (this.swept) return
    this.swept = true
    const active = new Set(this.supervisor.activeRunIds())
    for (const entry of this.journal.all()) {
      if (active.has(entry.assignment.runId)) continue
      if (!isTerminalRunState(entry.state)) continue
      await this.supervisor.discardIfEmpty(entry.assignment.runId)
    }
    // Run branches the journal has no worktree or no record for.
    const paths = this.options.hostedSubscriptions
      ? (this.device.repos ?? []).map(repo => repo.path)
      : this.repositories.paths()
    for (const repoPath of paths) {
      const branches = await this.worktrees
        .runBranches(repoPath)
        .catch(() => [])
      for (const { runId, worktree } of branches) {
        if (active.has(runId)) continue
        const known = this.journal.get(runId)
        if (!known) {
          await this.supervisor.discardOrphan(runId, worktree, repoPath)
        } else if (!known.worktree) {
          await this.supervisor.discardIfEmpty(runId)
        }
      }
    }
  }

  private usesHostedWorkspace(assignment: RunAssignment): boolean {
    // File checks and delivery reports retain their registered isolated
    // workspace while read-only policy omits interactive desktop authority.
    return Boolean(assignment.issueId !== null && this.options.hostedSubscriptions &&
      (assignment.computer || ((assignment.factoryCheck || assignment.factoryExecuteKind === 'deliverable') && assignment.policy?.readOnly)))
  }

  private repository(assignment: RunAssignment): DeviceRepo {
    const settings = this.device.repos?.find(repo => repo.repoId === assignment.repoId)
    if (assignment.remoteUrl) {
      const { key } = normalizeRepository(assignment.remoteUrl, { allowFile: daemonTestMode(process.env) })
      return { ...settings, repoId: assignment.repoId, name: key.split('/').at(-1)!, path: this.repositories.pathFor(assignment.remoteUrl) }
    }
    if (assignment.issueId === null) return {
      repoId: assignment.repoId, name: 'Workspace',
      path: this.repositories.threadPath(assignment.deviceId, assignment.threadId),
    }
    if (this.usesHostedWorkspace(assignment) && settings) return settings
    throw new DaemonError(DAEMON_RPC_ERRORS.repoNotAllowed, 'Repository URL required; dispatch a new thread.')
  }

  private async pruneWorktrees() {
    const retentionMs = this.options.retentionMs ?? 7 * 24 * 60 * 60 * 1000
    const entries = this.journal.all()
    // Follow-up runs work in the worktree of the run they continue: keep it
    // while any of them is unfinished, and count retention from the last.
    const inUse = new Set(
      entries
        .filter((e) => !isTerminalRunState(e.state))
        .flatMap((e) => (e.worktree ? [e.worktree] : []))
    )
    const lastUsed = new Map<string, string>()
    for (const e of entries) {
      if (!e.worktree) continue
      const seen = lastUsed.get(e.worktree)
      if (!seen || e.updatedAt > seen) lastUsed.set(e.worktree, e.updatedAt)
    }
    const finished = entries
      .filter(
        (e) => !this.supervisor.activeRunIds().includes(e.assignment.runId)
      )
      .filter((e) => isTerminalRunState(e.state))
      .flatMap((e) => {
        const path = this.worktrees.pathFor(e.assignment.runId)
        let repoPath: string | undefined
        try { repoPath = this.repository(e.assignment).path } catch { /* Legacy checkout is never touched. */ }
        return repoPath && !inUse.has(path)
          ? [
              {
                runId: e.assignment.runId,
                repoPath,
                finishedAt: lastUsed.get(path) ?? e.updatedAt,
              },
            ]
          : []
      })
    await this.worktrees.prune(finished, retentionMs)
  }

  /** The device session as `daemon status` shows it. */
  sessionState(): DaemonSessionState {
    if (this.blocked) return this.blocked
    if (!this.device.credential) return "signed_out"
    return this.sessionOpen ? "open" : "connecting"
  }

  status(): DaemonStatus & { session: DaemonSessionState; requiredVersion: string | null } {
    const { serverUrl } = this.options.link
    const session = this.sessionState()
    const savedOwnerId = this.device.serverUrl === serverUrl ? this.device.ownerId : undefined
    const repairable = serverUrl && !this.options.hostedSubscriptions && session === 'signed_out' && this.server === 'unregistered'
    return {
      session,
      requiredVersion: this.requiredVersion ?? null,
      daemonVersion: DAEMON_VERSION,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      pid: process.pid,
      dataDir: this.paths.dataDir,
      serverUrl,
      profileOwnerId: repairable ? this.options.expectedOwnerId ?? savedOwnerId : undefined,
      ownerId: this.registration?.ownerId,
      deviceId: this.device.deviceId ?? null,
      workspaceId: this.device.workspaceId ?? null,
      signedIn: Boolean(this.device.credential),
      server: this.server,
      harnesses: this.inventory.harnesses,
      runs: this.supervisor.list(),
      worktreeDiskBytes: this.cachedDiskUsage(),
      pendingUploads: this.outbox.pending(),
      draining: this.draining,
      quotas: this.quota?.snapshot().quotas ?? [],
    }
  }

  private handlers(): RpcHandlers {
    return {
      "daemon.status": async () => {
        await this.inventoryReady
        return this.status()
      },
      "quota.snapshot": async () => {
        if (!this.quota) return unknownQuotaReport()
        await this.quota.refresh()
        return this.quota.snapshot()
      },
      "daemon.drain": () => {
        this.draining = true
        // Give the response time to reach the caller before sockets close.
        setTimeout(() => {
          void this.stop().then(() => this.options.onDrained?.())
        }, 50)
        return { ok: true as const }
      },
      "daemon.update": async () => ({ state: await this.requestUpdate() }),
      "device.foreman": params => {
        if (!this.foreman || !this.sessionOpen || !this.registered || this.blocked || this.draining || this.stopped || this.updating)
          throw new DaemonError(DAEMON_RPC_ERRORS.unauthorized, 'localSignInRequired')
        return this.foreman.control(params)
      },
      "device.setCredential": ({ credential, workspaceId, traceContext, serverUrl, ownerId }) => {
        const expected = this.options.expectedOwnerId ?? this.device.ownerId
        if (!this.options.hostedSubscriptions && this.options.link.serverUrl &&
          (serverUrl !== this.options.link.serverUrl || workspaceId !== undefined || !ownerId || (expected && ownerId !== expected)))
          throw new DaemonError(DAEMON_RPC_ERRORS.unauthorized, 'localDeviceMismatch')
        // An account can register its device in another workspace (ADR ORV-284).
        // A different account must sign in to a separate profile.
        this.saveDevice({
          credential,
          serverUrl: this.options.link.serverUrl ?? serverUrl, ownerId: ownerId ?? expected,
          workspaceId: workspaceId ?? this.device.workspaceId,
        })
        this.revokeLocalComputerGrants()
        this.clearRegistration()
        this.registrationTraceContext = traceContext
        // A new session for the new credential, now: it registers, then opens its socket.
        for (const arrived of [...this.credentialArrived]) arrived()
        this.session?.redial(true)
        return { ok: true as const }
      },
      "device.clearCredential": async params => {
        const expected = params?.expected
        if (expected && (expected.serverUrl !== this.options.link.serverUrl ||
          expected.ownerId !== (this.registration?.ownerId ?? this.options.expectedOwnerId ?? this.device.ownerId)))
          throw new DaemonError(DAEMON_RPC_ERRORS.unauthorized, 'localDeviceMismatch')
        // Signed out in the app: stop talking to the server as that person.
        // The device id stays, so signing in again keeps the device.
        this.saveDevice({ credential: undefined })
        this.revokeLocalComputerGrants()
        this.clearRegistration()
        this.registrationTraceContext = undefined
        this.updateVersion = undefined
        this.server = "unregistered"
        this.session?.redial(true)
        await Promise.all([this.closingForeman, ...this.supervisor.activeRunIds().map(id => this.supervisor.cancel(id))])
        return { ok: true as const }
      },
      "runs.start": ({ runId }) => this.claimAndStart(runId),
      "runs.list": () => this.supervisor.list(),
      "runs.send": async ({ runId, text }) => {
        await this.supervisor.send(runId, text)
        return { ok: true as const }
      },
      "runs.cancel": ({ runId }) => this.supervisor.cancel(runId),
    }
  }

  /** Never blocks status: the walk runs in the background, at most every few minutes. */
  private cachedDiskUsage(): number {
    this.worktrees.diskUsage().catch((err: unknown) => {
      this.log.warn({ err }, "could not measure worktree disk usage")
    })
    return this.worktrees.cachedDiskUsage()
  }

  /** Graceful stop: active runs stay journaled and resume on next start. */

  private maintenanceIdle() {
    return !this.stopped && !this.draining && !this.updating && this.claims.size === 0 && this.supervisor.activeRunIds().length === 0
  }

  private startMaintenance(work: () => Promise<void>, failed: () => void = () => {}) {
    if (!this.maintenanceIdle()) return
    this.updating = true
    this.maintenance = work().catch(() => {
      this.updating = false
      failed()
      this.log.warn('Daemon update or restart failed; check service installation and npm configuration')
    }).finally(() => { this.maintenance = null })
  }

  private get updateStateFile() { return join(this.paths.dataDir, 'auto-update.json') }

  /** A server named this release (a report answer, a commands read, a 426), or npm did for a refused daemon. */
  private learnRelease(latest: string | undefined) {
    if (newerStableVersion(latest, this.knownLatest ?? DAEMON_VERSION)) this.knownLatest = latest
    this.offerUpdate(latest)
  }

  /** The server names a newer release: install it when idle (checkAutoUpdate), unless that version is backing off. */
  private offerUpdate(latest: string | undefined) {
    if (!this.options.autoUpdate || this.updating || this.updateVersion || !newerStableVersion(latest, DAEMON_VERSION)) return
    if (updateAllowed(this.updateStateFile, latest)) this.updateVersion = latest
  }

  /** Installs the named release once no run or claim is active; the local timer calls it again. */
  private checkAutoUpdate() {
    const runtime = this.options.autoUpdate
    if (!runtime || this.draining || this.updating || !this.updateVersion || !this.maintenanceIdle()) return
    const version = this.updateVersion
    this.updateVersion = undefined
    if (!updateAllowed(this.updateStateFile, version)) return
    let code: 'install_failed' | 'restart_failed' = 'install_failed'
    this.startMaintenance(async () => {
      await runtime.install(version)
      if (this.stopped) return
      code = 'restart_failed'
      await restartService(false, () => {}, undefined, () => !this.stopped)
    }, () => {
      recordUpdateFailure(this.updateStateFile, version, code)
      // Nothing beats any more: tell the server once, now that it changed.
      void this.reportNow()
    })
  }

  /**
   * `daemon.update`: ask the server now (one pass, whose commands read names
   * its release) instead of waiting for a push. A daemon the server refused
   * asks npm instead. The install still waits for idle.
   */
  private async requestUpdate(): Promise<"unmanaged" | "current" | "waiting" | "installing"> {
    if (!this.options.autoUpdate) return "unmanaged"
    if (this.blocked === "update_required") {
      if (!this.updating && !this.updateVersion) await this.findRequiredUpdate(this.requiredVersion)
    } else if (!this.updating && !this.updateVersion && this.sessionOpen) await this.syncWithServer().catch(() => undefined)
    this.checkAutoUpdate()
    return this.updating ? "installing" : this.updateVersion ? "waiting" : "current"
  }

  stop(): Promise<void> {
    return (this.stopPromise ??= this.stopInternal())
  }

  private async stopInternal() {
    this.stopped = true
    if (this.foreman) this.clearRegistration(false)
    await this.closingForeman
    this.localComputerBroker?.suspend()
    await this.starting?.catch(() => undefined)
    await this.maintenance
    if (this.localTimer) clearInterval(this.localTimer)
    if (this.rotationTimer) clearTimeout(this.rotationTimer)
    await this.quota?.stop()
    this.lifetime.abort()
    await Promise.allSettled(this.mcpChecks.values())
    for (const arrived of [...this.credentialArrived]) arrived()
    await this.session?.stop()
    await this.syncing
    await this.checkpointScan
    // A commands read starts claims outside the pass. Abort their HTTP
    // requests and settle them before stopping the run supervisor.
    await Promise.allSettled(this.claims.values())
    await this.rpc?.close()
    try {
      await this.supervisor?.stop()
    } finally {
      await this.localComputerBroker?.close()
      await this.cloudComputerBroker?.close()
    }
    await this.outbox?.close()
    this.options.link.clearCredential?.()
    await daemonTracer.shutdown()
    const release = this.releaseLock
    this.releaseLock = null
    await release?.().catch((err: unknown) => {
      this.log.warn({ err }, "could not release the daemon lock")
    })
    this.log.info("daemon stopped")
    // Close the log file only if this daemon opened it.
    if (!this.options.log) await closeLogger(this.log)
  }
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  return new Daemon(options).start()
}

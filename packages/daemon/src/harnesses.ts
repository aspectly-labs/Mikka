// The device's capability report: what this machine can run, not which
// agents the person installed. The daemon runs its own pinned Claude Code
// and Codex (harness-install.ts), so a device needs neither installed; it
// reports OS/arch, free disk, Docker and each harness's install state.
import { statfsSync } from "node:fs"
import { arch, platform } from "node:os"
import { isDeepStrictEqual } from "node:util"

import type { DeviceRunnerCapability, Harness, HarnessInfo } from "@mikka/protocol"
import { logCodedError } from "@mikka/protocol/coded-error"
import { daemonTestMode } from "@mikka/protocol/repository"
import { execa } from "execa"

import { reusableHostedModels, type HostedModelProbe } from "./cloud-model-probe"
import { ensureHarness, managedHarnessReport, type HarnessStore, type ManagedHarness } from "./harness-install"
import type { Logger } from "./log"
import { probeHarnessModels, sweepModelProbeHomes, type ModelReport } from "./model-probe"
import { DAEMON_VERSION } from "./paths"
import { preflightLocalSubscription } from "./subscription-preflight"

/** Whether a Docker engine answers; the CLI alone is not enough. */
async function dockerAvailable(): Promise<boolean> {
  try {
    const { exitCode } = await execa("docker", ["info", "--format", "{{.ServerVersion}}"], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      extendEnv: false,
      timeout: 5_000,
      stdin: "ignore",
      reject: false,
    })
    return exitCode === 0
  } catch {
    return false
  }
}

function freeDiskBytes(dir: string): number | null {
  try {
    const stats = statfsSync(dir)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return null
  }
}

export interface HarnessOptions {
  dataDir: string
  /** Skip initial CLI detection (tests). */
  harnesses?: HarnessInfo[]
  /** Run adapters and probes use the same explicit binary overrides. */
  harnessBinaries?: Partial<Record<ManagedHarness | "cursor", string>>
  /** Enabled by default except in test mode or with an injected local list. */
  modelProbe?: boolean
  /** Anonymous official-CLI probes held in memory by the trusted preloader. */
  preloadedModels?: HostedModelProbe
}

interface HarnessHost {
  store: HarnessStore
  log: Logger
  adapters: { has(harness: Harness): boolean }
  hosted?: { harnesses: readonly ManagedHarness[]; binaries: HostedModelProbe["binaries"] }
  computerBroker: boolean
  toolApproval: boolean
  nativeContext: boolean
}

const HARNESS_RESCAN_MS = 5 * 60_000
const MODEL_PROBE_MS = 6 * 60 * 60_000

type HarnessFacts = Omit<HarnessInfo, keyof ModelReport>
type Installs = ReturnType<typeof managedHarnessReport>

/** One inventory for registration, status and device reports. CLI catalogues
 * replace each other in full, independently of installation and readiness. */
export class HarnessInventory {
  private facts: HarnessFacts[] = []
  private reports = new Map<Harness, ModelReport>()
  private installs?: Installs
  private docker = false
  private readonly probeEnabled: boolean
  private nextScan = 0
  private nextProbe = 0
  private refreshing?: Promise<boolean>
  private redetect = false

  constructor(private readonly options: HarnessOptions, private readonly host: HarnessHost) {
    this.probeEnabled = options.modelProbe ?? (!daemonTestMode(process.env) && (host.hosted !== undefined || !options.harnesses))
  }

  get harnesses(): HarnessInfo[] {
    return this.facts.map(info => ({ ...info, ...this.reports.get(info.harness) }))
  }

  get runner(): DeviceRunnerCapability | undefined {
    if (this.host.hosted) return undefined
    return {
      os: platform(), arch: arch(), freeDiskBytes: freeDiskBytes(this.options.dataDir),
      docker: this.docker, harnesses: managedHarnessReport(this.host.store),
    }
  }

  /** Resolve capabilities before registration. Downloads only happen in the background. */
  async start() {
    sweepModelProbeHomes(this.options.dataDir)
    const { hosted, computerBroker, toolApproval } = this.host
    if (!hosted) {
      const installs = managedHarnessReport(this.host.store)
      const checkDocker = !this.options.harnesses && !this.options.harnessBinaries && !daemonTestMode(process.env)
      const injected = this.options.harnesses?.map(info => this.seed(info))
      await this.scanLocal(installs, checkDocker, injected)
      return
    }
    this.facts = hosted.harnesses.filter(harness => this.host.adapters.has(harness)).map(harness => ({
      harness, installed: true, version: null, coordinator: false, subscriptionBroker: true,
      ...(computerBroker ? { computerBroker: true } : {}),
      ...(toolApproval ? { toolApproval: true } : {}),
      ...(harness === "claude_code" ? { subscriptionModelCatalogue: true, claudeGoal: true } : { activeTurnSteer: true }),
    }))
    const preloaded = this.probeEnabled && reusableHostedModels(this.options.preloadedModels, hosted.binaries)
    if (preloaded) {
      for (const info of preloaded) this.seed(info)
      // A frozen template may be weeks old. Start the TTL at handoff.
      this.nextProbe = Date.now() + MODEL_PROBE_MS
    }
  }

  /** Split initial reports once so a later probe can omit any optional field. */
  private seed({ models, modelSlots, defaultModelSlot, ...facts }: HarnessInfo): HarnessFacts {
    if (models || modelSlots || defaultModelSlot) {
      this.reports.set(facts.harness, { models, modelSlots, ...(defaultModelSlot ? { defaultModelSlot } : {}) })
    }
    return facts
  }

  private localOffers(installs: Installs, injected?: HarnessFacts[]) {
    const detected: HarnessFacts[] = injected ?? [
      // A supported build can be installed on first use.
      ...installs.map(({ harness, state, version }) => ({ harness, installed: state !== "unsupported", version })),
      ...(daemonTestMode(process.env) ? [{ harness: "mock" as const, installed: true, version: DAEMON_VERSION }] : []),
    ]
    return detected.filter(info => this.host.adapters.has(info.harness))
  }

  private async scanLocal(installs: Installs, checkDocker = true, injected?: HarnessFacts[]) {
    this.installs = this.options.harnesses ? undefined : installs
    this.nextScan = Date.now() + HARNESS_RESCAN_MS
    const [docker, facts] = await Promise.all([
      checkDocker && dockerAvailable(),
      Promise.all(this.localOffers(installs, injected).map(info => this.localFacts(info))),
    ])
    // A download may finish while a scheduled scan is still checking Docker.
    if (this.installs && this.installs !== installs) return false
    this.docker = docker
    this.facts = facts
    return true
  }

  private async localFacts(info: HarnessFacts): Promise<HarnessFacts> {
    const { subscriptionBroker, subscriptionModelCatalogue, subscriptionPreflight, ...facts } = info
    const { harness, installed } = facts
    const { toolApproval, nativeContext, store, log } = this.host
    facts.coordinator = false
    const managed = harness === "claude_code" || harness === "codex"
    facts.toolApproval = managed && toolApproval ? true : undefined
    if (harness === "codex" && installed) {
      facts.activeTurnSteer = true
      facts.codexGoal = true
      facts.codexGoalResume = true
    }
    // Only advertise a checked runner with both the live gate and a run-bound context.
    if (!managed || !installed || !toolApproval || !nativeContext) return facts
    const result = await preflightLocalSubscription(harness, { store, scratchDir: this.options.dataDir, binary: this.options.harnessBinaries?.[harness] })
    if (result.ready) return { ...facts, version: result.version, subscriptionBroker: true, ...(harness === "claude_code" ? { subscriptionModelCatalogue: true } : {}) }
    logCodedError(result.error, { harness }, log)
    return { ...facts, subscriptionPreflight: result.error.detail }
  }

  private changedInstalls() {
    if (!this.installs) return
    const current = managedHarnessReport(this.host.store)
    if (!isDeepStrictEqual(this.installs, current)) return current
  }

  /** Startup and local ticks share one schedule. A redetect joins any probe
   * in progress and takes responsibility for reporting with its receipt. */
  refresh(trigger: "scheduled" | "redetect"): Promise<boolean> | undefined {
    if (trigger === "redetect") this.redetect = true
    const now = Date.now()
    let scan: Installs | undefined
    if (trigger === "scheduled" && this.installs && now >= this.nextScan) {
      this.nextScan = now + HARNESS_RESCAN_MS
      scan = this.changedInstalls()
    }
    if (this.refreshing) {
      if (scan) return this.scanLocal(scan)
      return trigger === "redetect" ? this.refreshing : undefined
    }
    if (!this.redetect && !scan && (!this.probeEnabled || now < this.nextProbe)) return
    this.refreshing = this.update(scan).finally(() => {
      this.refreshing = undefined
      this.redetect = false
    })
    return this.refreshing
  }

  private async update(scan?: Installs) {
    const reports = new Map(this.reports)
    const probed = new Set<Harness>()
    const probeOffers = async (offers: HarnessFacts[]) => {
      if (!this.probeEnabled) return
      this.nextProbe = Date.now() + MODEL_PROBE_MS
      await Promise.all(offers.map(({ harness, installed }) => {
        if (!installed || probed.has(harness)) return
        probed.add(harness)
        return this.probe(harness, reports)
      }))
    }

    // Withdraw lost readiness before a probe can wait on a reinstall.
    let changed = scan ? await this.scanLocal(scan) : false
    if (!this.redetect || this.host.hosted) {
      await probeOffers(this.facts)
      // A first install changes readiness even when a probe returns no models.
      const installed = this.changedInstalls()
      if (installed && !this.redetect) changed = await this.scanLocal(installed)
    }
    // A command can arrive while the earlier preflight is already in progress.
    // Reuse its model work, but sample local readiness after the command.
    if (this.redetect && !this.host.hosted) {
      await probeOffers(this.localOffers(managedHarnessReport(this.host.store)))
      await this.scanLocal(managedHarnessReport(this.host.store))
    }
    changed ||= !isDeepStrictEqual(this.reports, reports)
    this.reports = reports
    return !this.redetect && changed
  }

  private async probe(harness: Harness, reports: Map<Harness, ModelReport>) {
    if (harness !== "codex" && harness !== "claude_code") return
    try {
      const binary = this.host.hosted ? this.host.hosted.binaries[harness]
        : this.options.harnessBinaries?.[harness] ?? await ensureHarness(this.host.store, harness)
      if (!binary) return
      const report = await probeHarnessModels(harness, binary, { scratchDir: this.options.dataDir })
      if (report) reports.set(harness, report)
      else this.host.log.warn({ harness }, "harness reported no models")
    } catch (err) {
      this.host.log.warn({ harness, err }, "model probe failed")
    }
  }
}

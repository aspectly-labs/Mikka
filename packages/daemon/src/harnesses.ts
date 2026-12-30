// Managed builds and a CLI already installed by this OS user are distinct
// choices. Only the latter can use the local CLI's own login.
import { statSync, statfsSync } from "node:fs"
import { arch, platform } from "node:os"
import { isDeepStrictEqual } from "node:util"

import type { DeviceRunnerCapability, Harness, HarnessInfo } from "@mikka/protocol"
import { daemonTestMode } from "@mikka/protocol/repository"
import { execa } from "execa"

import { installedCursorBinary } from "./adapters/cursor"
import { reusableHostedModels, type HostedModelProbe } from "./cloud-model-probe"
import { harnessInstallState, managedHarnessReport, type HarnessStore, type ManagedHarness } from "./harness-install"
import type { Logger } from "./log"
import { installedBinary, probeHarnessModels, sweepModelProbeHomes, type ModelReport } from "./model-probe"
import { DAEMON_VERSION } from "./paths"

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
  /** Explicit binary overrides for the run adapters. */
  harnessBinaries?: Partial<Record<ManagedHarness | "cursor", string>>
  /** Allow an already prepared catalogue from a trusted hosted installation. */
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
  allowInstall?: boolean
}

const HARNESS_RESCAN_MS = 5 * 60_000

type HarnessFacts = Omit<HarnessInfo, keyof ModelReport>
type Installs = ReturnType<typeof managedHarnessReport>

export class HarnessInventory {
  private facts: HarnessFacts[] = []
  private reports = new Map<Harness, ModelReport>()
  private installs?: Installs
  private docker = false
  private nextScan = 0

  constructor(private readonly options: HarnessOptions, private readonly host: HarnessHost) {}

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

  /** Resolve capabilities before registration, including on signed-out startup. */
  async start() {
    sweepModelProbeHomes(this.options.dataDir)
    const { hosted, computerBroker, toolApproval } = this.host
    if (!hosted) {
      const docker = !this.options.harnesses && !this.options.harnessBinaries && !daemonTestMode(process.env) && await dockerAvailable()
      const installs = managedHarnessReport(this.host.store)
      const injected = this.options.harnesses?.map(info => this.seed(info))
      await this.scanLocal(installs, docker, injected)
      return
    }
    this.facts = hosted.harnesses.filter(harness => this.host.adapters.has(harness)).map(harness => ({
      harness, installed: true, version: null, coordinator: false, subscriptionBroker: true,
      ...(computerBroker ? { computerBroker: true } : {}),
      ...(toolApproval ? { toolApproval: true } : {}),
      ...(harness === "claude_code" ? { subscriptionModelCatalogue: true, claudeGoal: true } : { activeTurnSteer: true }),
    }))
    const preloaded = this.options.modelProbe !== false && reusableHostedModels(this.options.preloadedModels, hosted.binaries)
    if (preloaded) for (const info of preloaded) this.seed(info)
  }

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

  private async scanLocal(installs: Installs, startupDocker?: boolean, injected?: HarnessFacts[]) {
    this.installs = this.options.harnesses ? undefined : installs
    this.nextScan = Date.now() + HARNESS_RESCAN_MS
    const docker = startupDocker ?? await dockerAvailable()
    const detected = this.localOffers(installs, injected)
    const native = this.host.nativeContext && this.host.toolApproval && !injected && this.options.modelProbe !== false
    const offers: HarnessInfo[] = await Promise.all(detected.map(async info => {
      const { harness } = info
      if (!native || (harness !== "codex" && harness !== "claude_code")) return info
      const binary = installedBinary(harness, this.options.harnessBinaries?.[harness])
      if (!binary) return info
      const models = await probeHarnessModels(harness, binary, { scratchDir: this.options.dataDir, localCli: true })
      return models ? { ...info, installed: true, localCli: true as const, ...models } : info
    }))
    if (!injected && this.host.adapters.has("cursor") && !offers.some(info => info.harness === "cursor")) {
      const cursorBinary = installedCursorBinary(this.options.harnessBinaries?.cursor)
      if (cursorBinary) {
        const models = native
          ? await probeHarnessModels("cursor", cursorBinary, { scratchDir: this.options.dataDir, localCli: true })
          : null
        offers.push({ harness: "cursor", installed: true, localCli: true as const, version: null, ...models })
      }
    }
    // A manual refresh can finish while an older scan waits for a CLI.
    if (this.installs && this.installs !== installs) return false
    this.docker = docker
    if (!injected) this.reports.clear()
    this.facts = offers.map(info => this.localFacts(this.seed(info)))
    return true
  }

  private localFacts(info: HarnessFacts): HarnessFacts {
    const { subscriptionBroker, subscriptionModelCatalogue, subscriptionPreflight, ...facts } = info
    const { harness, installed } = facts
    const { toolApproval, nativeContext, store, allowInstall } = this.host
    facts.coordinator = false
    const managed = harness === "claude_code" || harness === "codex"
    facts.toolApproval = managed && toolApproval ? true : undefined
    if (harness === "codex" && installed) {
      facts.activeTurnSteer = true
      facts.codexGoal = true
      facts.codexGoalResume = true
    }
    if (!managed || !installed || !toolApproval || !nativeContext) return facts
    const override = this.options.harnessBinaries?.[harness]
    const pin = harnessInstallState(store, harness)
    const file = override && statSync(override, { throwIfNoEntry: false })
    const available = override ? file && file.isFile() && (file.mode & 0o111) !== 0
      : pin.state === 'installed' || (allowInstall && pin.state === 'not_installed')
    if (!available) return { ...facts, subscriptionPreflight: 'cli_missing' }
    return { ...facts, version: override ? null : pin.version, subscriptionBroker: true,
      ...(harness === 'claude_code' ? { subscriptionModelCatalogue: true } : {}) }
  }

  /** A redetect command reports the facts with its own command receipt. */
  refresh(trigger: "scheduled" | "redetect"): Promise<boolean> | undefined {
    if (this.host.hosted) return
    const redetect = trigger === "redetect"
    if (!redetect && (!this.installs || Date.now() < this.nextScan)) return
    this.nextScan = Date.now() + HARNESS_RESCAN_MS
    const current = managedHarnessReport(this.host.store)
    if (!redetect && isDeepStrictEqual(this.installs, current)) return
    return this.scanLocal(current).then(changed => !redetect && changed)
  }
}

import { randomUUID } from "node:crypto"
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { CodedError } from "@mikka/protocol/coded-error"
import { buildChildEnv } from "../src/env"
import * as installer from "../src/harness-install"
import { HARNESS_PINS, harnessBinaryPath, platformKey, type HarnessStore, type ManagedHarness } from "../src/harness-install"
import { HarnessInventory } from "../src/harnesses"
import { createLogger } from "../src/log"
import { Daemon } from "../src/main"
import * as probe from "../src/model-probe"
import { MemoryServer } from "./memory-server"
import { preflightLocalSubscription } from "../src/subscription-preflight"
import { cleanupTempDirs, tempDir, waitFor } from "./helpers"

const daemons: Daemon[] = []
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  cleanupTempDirs()
})

type FakeOptions = { version?: string; output?: string; exitCode?: number; hang?: boolean }
function fakeCli(harness: ManagedHarness, initial: FakeOptions = {}) {
  const dir = tempDir(), binary = join(dir, "cli.mjs"), record = join(dir, "calls.jsonl")
  const write = (options: FakeOptions = {}) => {
    const version = options.version ?? HARNESS_PINS.harnesses[harness].version
    const output = options.output ?? (harness === "codex" ? `codex-cli ${version}` : `${version} (Claude Code)`)
    writeFileSync(binary, `#!${process.execPath}
import { appendFileSync } from "node:fs"
appendFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.HOME, cwd: process.cwd(), envNames: Object.keys(process.env), pid: process.pid }) + "\\n")
if (${Boolean(options.hang)}) await new Promise(resolve => setTimeout(resolve, 60000))
process.stdout.write(${JSON.stringify(output)} + "\\n")
process.exit(${options.exitCode ?? 0})
`)
    chmodSync(binary, 0o755)
  }
  write(initial)
  const calls = (): { args: string[]; home: string; cwd: string; envNames: string[]; pid: number }[] =>
    existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").map(line => JSON.parse(line)) : []
  return { binary, record, write, calls }
}

const options = () => ({ store: { root: tempDir() }, scratchDir: tempDir() })

function installFake(store: HarnessStore, harness: ManagedHarness, cli: ReturnType<typeof fakeCli>) {
  const pin = HARNESS_PINS.harnesses[harness], binary = harnessBinaryPath(store, harness), dir = dirname(dirname(binary))
  mkdirSync(dirname(binary), { recursive: true })
  copyFileSync(cli.binary, binary)
  chmodSync(binary, 0o755)
  for (const name of pin.companions ?? []) {
    const companion = join(dirname(binary), name)
    copyFileSync(cli.binary, companion)
    chmodSync(companion, 0o755)
  }
  writeFileSync(join(dir, ".mikka-installed"), `complete-package-v1\n${pin.platforms[platformKey()].integrity}${pin.companions?.length ? `\n${pin.companions.join("\n")}` : ""}`)
  return binary
}

describe("subscription startup preflight", () => {
  it.each(["codex", "claude_code"] as const)("%s checks the child environment, strips dirty parent credentials and uses an empty home", async harness => {
    const cli = fakeCli(harness), config = options()
    const result = await preflightLocalSubscription(harness, { ...config, binary: cli.binary,
      hostEnv: { ...process.env, OPENAI_API_KEY: "fixture-key", ANTHROPIC_API_KEY: "fixture-key", GH_TOKEN: "fixture-token", CLAUDE_CONFIG_DIR: "/fixture/private", NODE_OPTIONS: "--inspect" } })
    expect(result).toEqual({ ready: true, version: HARNESS_PINS.harnesses[harness].version })
    const [call] = cli.calls()
    expect(call.args).toEqual(["--version"])
    expect(call.home.startsWith(config.scratchDir)).toBe(true)
    expect(call.home).not.toBe(process.env.HOME)
    expect(call.cwd).toBe(call.home)
    for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GH_TOKEN", "CLAUDE_CONFIG_DIR", "NODE_OPTIONS"]) expect(call.envNames).not.toContain(key)
    expect(existsSync(call.home)).toBe(false)
    expect(readdirSync(config.scratchDir)).toEqual([])
  })

  it("refuses a contaminated child result before executing any CLI", async () => {
    const cli = fakeCli("codex")
    const result = await preflightLocalSubscription("codex", { ...options(), binary: cli.binary,
      buildEnv: () => ({ ...buildChildEnv(), OPENAI_API_KEY: "fixture-only" }) })
    expect(result).toMatchObject({ ready: false, error: { code: "subscription_local_runtime_unavailable", detail: "env_not_clean" } })
    expect(cli.calls()).toEqual([])
  })

  it("keeps an environment-builder exception as a coded failure without aborting daemon startup", async () => {
    const cli = fakeCli("codex"), cause = new Error("fixture child-environment failure")
    const result = await preflightLocalSubscription("codex", { ...options(), binary: cli.binary,
      buildEnv: () => { throw cause } })
    expect(result).toMatchObject({ ready: false, error: { code: "subscription_local_runtime_unavailable", detail: "env_not_clean" } })
    if (!result.ready) expect(result.error.cause).toBe(cause)
    expect(cli.calls()).toEqual([])
  })

  it("reports a missing override or not-yet-installed managed CLI without downloading anything", async () => {
    const config = options()
    expect(await preflightLocalSubscription("codex", { ...config, binary: join(tempDir(), "missing") })).toMatchObject({ ready: false, error: { detail: "cli_missing" } })
    expect(await preflightLocalSubscription("codex", config)).toMatchObject({ ready: false, error: { detail: "cli_missing" } })
    expect(readdirSync(config.store.root)).toEqual([])
  })

  it.each(["codex", "claude_code"] as const)("%s rejects the wrong version and unrecognized version output", async harness => {
    const cli = fakeCli(harness, { version: "0.0.1" }), config = options()
    expect(await preflightLocalSubscription(harness, { ...config, binary: cli.binary })).toMatchObject({ ready: false, error: { detail: "cli_version_mismatch" } })
    cli.write({ output: `unrelated program ${HARNESS_PINS.harnesses[harness].version}` })
    expect(await preflightLocalSubscription(harness, { ...config, binary: cli.binary })).toMatchObject({ ready: false, error: { detail: "cli_version_mismatch" } })
  })

  it("keeps a safe coded failure for a nonzero exit or timeout and removes the probe home", async () => {
    for (const failure of [{ exitCode: 2 }, { hang: true }]) {
      const cli = fakeCli("codex", failure), config = options()
      const result = await preflightLocalSubscription("codex", { ...config, binary: cli.binary, timeoutMs: 1000 })
      expect(result).toMatchObject({ ready: false, error: { code: "subscription_local_runtime_unavailable", detail: "adapter_start_failed" } })
      if (!result.ready) {
        expect(result.error).toBeInstanceOf(CodedError)
        expect(result.error.cause).toBeInstanceOf(Error)
        expect(result.error.message).toBe("subscription_local_runtime_unavailable (adapter_start_failed)")
      }
      expect(readdirSync(config.scratchDir)).toEqual([])
      for (const call of cli.calls()) expect(() => process.kill(call.pid, 0)).toThrow()
    }
  })

  it("executes the managed binary and checks its actual version and required Codex companion", async () => {
    const config = options(), cli = fakeCli("codex"), pin = HARNESS_PINS.harnesses.codex
    const binary = installFake(config.store, "codex", cli)
    const companion = join(dirname(binary), "codex-code-mode-host")
    expect(await preflightLocalSubscription("codex", config)).toEqual({ ready: true, version: pin.version })
    cli.write({ version: "0.0.1" })
    copyFileSync(cli.binary, binary)
    expect(await preflightLocalSubscription("codex", config)).toMatchObject({ ready: false, error: { detail: "cli_version_mismatch" } })
    rmSync(companion)
    expect(await preflightLocalSubscription("codex", config)).toMatchObject({ ready: false, error: { detail: "cli_missing" } })
  })
})

describe("daemon subscription capability", () => {
  async function daemonFor(binary: string) {
    const server = new MemoryServer(), link = server.link()
    const context = vi.fn(async () => { throw new Error("preflight must not acquire a subscription context") })
    const approval = vi.fn(async () => { throw new Error("preflight must not start a run") })
    link.nativeContext = context
    link.prepareRunToolApproval = approval
    const daemon = new Daemon({ dataDir: tempDir(), flavor: "dev", link, credential: "fixture",
      harnesses: [{ harness: "codex", installed: true, version: "unchecked", subscriptionBroker: true, subscriptionPreflight: "env_not_clean" }],
      harnessBinaries: { codex: binary }, modelProbe: false, log: createLogger({ level: "silent" }) })
    daemons.push(daemon)
    await daemon.start()
    const redetect = async () => {
      const id = randomUUID()
      vi.spyOn(link, "fetchCommands").mockImplementationOnce(async (_, __, options) => {
        options?.onUpdates?.({ deviceCommands: [{ id, kind: "redetect" }] })
        return []
      })
      await daemon.syncWithServer()
      const receipt = server.reports.find(report => report.completedDeviceCommands?.includes(id))
      expect(receipt?.harnesses).toEqual(daemon.status().harnesses)
    }
    return { daemon, context, approval, redetect }
  }

  it("startup removes an unchecked broker claim when the CLI is missing", async () => {
    const { daemon, context, approval } = await daemonFor(join(tempDir(), "missing"))
    expect(daemon.status().harnesses[0]).toMatchObject({ installed: true, subscriptionPreflight: "cli_missing", coordinator:false })
    expect(daemon.status().harnesses[0].subscriptionBroker).toBeUndefined()
    expect(context).not.toHaveBeenCalled()
    expect(approval).not.toHaveBeenCalled()
  })

  it("redetect withdraws a formerly healthy broker and clears the failure after recovery", async () => {
    const cli = fakeCli("codex"), { daemon, context, approval, redetect } = await daemonFor(cli.binary)
    const codex = () => daemon.status().harnesses.find(info => info.harness === "codex")!
    expect(codex()).toMatchObject({ subscriptionBroker: true, version: HARNESS_PINS.harnesses.codex.version })
    expect(codex().subscriptionPreflight).toBeUndefined()
    cli.write({ version: "0.0.1" })
    await redetect()
    expect(codex().subscriptionBroker).toBeUndefined()
    expect(codex().subscriptionPreflight).toBe("cli_version_mismatch")
    cli.write()
    await redetect()
    expect(codex().subscriptionBroker).toBe(true)
    expect(codex().subscriptionPreflight).toBeUndefined()
    expect(context).not.toHaveBeenCalled()
    expect(approval).not.toHaveBeenCalled()
    expect(cli.calls()).toHaveLength(3)
  })

  function holdNextDockerCheck() {
    const dir = tempDir(), docker = join(dir, "docker"), started = join(dir, "started"), release = join(dir, "release")
    writeFileSync(docker, `#!/bin/sh
if [ -f "${started}" ]; then exit 0; fi
touch "${started}"
while [ ! -f "${release}" ]; do sleep 0.01; done
`, { mode: 0o755 })
    vi.stubEnv("PATH", `${dir}:${process.env.PATH}`)
    return { dir, started, release }
  }

  it("redetect reports an explicit CLI that becomes available while checking Docker", async () => {
    const cli = fakeCli("codex")
    rmSync(cli.binary)
    const { daemon, redetect } = await daemonFor(cli.binary)
    expect(daemon.status().harnesses[0].subscriptionPreflight).toBe("cli_missing")
    const { started, release } = holdNextDockerCheck()
    const refresh = redetect()
    try {
      await waitFor(() => existsSync(started))
      cli.write()
    } finally {
      writeFileSync(release, "")
    }
    await refresh
    const codex = daemon.status().harnesses.find(info => info.harness === "codex")!
    expect(codex.subscriptionBroker).toBe(true)
    expect(codex.subscriptionPreflight).toBeUndefined()
  })

  it("redetect rechecks a removed CLI when an earlier scan is waiting on Docker", async () => {
    const { dir, started, release } = holdNextDockerCheck()
    const server = new MemoryServer(), link = server.link(), codex = fakeCli("codex")
    link.nativeContext = vi.fn()
    link.prepareRunToolApproval = vi.fn()
    vi.spyOn(installer, "ensureHarness").mockImplementation(async store => installFake(store, "codex", codex))
    const daemon = await new Daemon({ dataDir: tempDir(), flavor: "dev", link, credential: "fixture",
      modelProbe: true, harnessBinaries: { claude_code: join(dir, "absent") }, log: createLogger({ level: "silent" }) }).start()
    daemons.push(daemon)
    const id = randomUUID()
    try {
      await waitFor(() => existsSync(started) && server.reports.length)
      rmSync(harnessBinaryPath({ root: daemon.paths.harness }, "codex"))
      vi.spyOn(link, "fetchCommands").mockImplementationOnce(async (_, __, options) => {
        options?.onUpdates?.({ deviceCommands: [{ id, kind: "redetect" }] })
        setImmediate(() => writeFileSync(release, ""))
        return []
      })
      await daemon.syncWithServer()
    } finally {
      if (!existsSync(release)) writeFileSync(release, "")
    }
    const receipt = server.reports.find(report => report.completedDeviceCommands?.includes(id))
    const info = receipt?.harnesses?.find(item => item.harness === "codex")
    expect(info?.subscriptionBroker).toBeUndefined()
    expect(info?.subscriptionPreflight).toBe("cli_missing")
    expect(codex.calls().map(call => call.args)).toEqual([["app-server"]])
  })

  async function localInventory(store: HarnessStore, modelProbe = true) {
    const device = new HarnessInventory({ dataDir: tempDir(), modelProbe }, {
      store, adapters: new Set(["codex", "claude_code"]), log: createLogger({ level: "silent" }),
      computerBroker: false, toolApproval: true, nativeContext: true,
    })
    await device.start()
    return device
  }

  it("startup reports a missing Codex companion removed while checking Docker", async () => {
    vi.stubEnv("MIKKA_TEST_MODE", "0")
    const store = { root: tempDir() }
    const binary = installFake(store, "codex", fakeCli("codex"))
    const { started, release } = holdNextDockerCheck()
    const startup = localInventory(store, false)
    try {
      await waitFor(() => existsSync(started))
      rmSync(join(dirname(binary), "codex-code-mode-host"))
    } finally {
      writeFileSync(release, "")
    }
    const device = await startup
    const codex = device.harnesses.find(info => info.harness === "codex")!
    expect(device.runner?.harnesses.find(info => info.harness === "codex")?.state).toBe("not_installed")
    expect(codex.subscriptionBroker).toBeUndefined()
    expect(codex.subscriptionPreflight).toBe("cli_missing")
  })

  it("redetect rechecks a removal during Docker detection with model probing disabled", async () => {
    const store = { root: tempDir() }, codex = fakeCli("codex")
    const binary = installFake(store, "codex", codex)
    const device = await localInventory(store, false)
    expect(device.harnesses[1].subscriptionBroker).toBe(true)
    const { started, release } = holdNextDockerCheck()
    const refresh = device.refresh("redetect")
    try {
      await waitFor(() => existsSync(started))
      rmSync(binary)
    } finally {
      writeFileSync(release, "")
    }
    await refresh
    expect(device.harnesses[1].subscriptionBroker).toBeUndefined()
    expect(device.harnesses[1].subscriptionPreflight).toBe("cli_missing")
  })

  it.each(["scheduled", "redetect"] as const)("%s withdraws missing brokers while a reinstall is pending", async trigger => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(0)
    const store = { root: tempDir() }, codex = fakeCli("codex")
    const binary = installFake(store, "codex", codex)
    const claude = installFake(store, "claude_code", fakeCli("claude_code"))
    const device = await localInventory(store)
    expect(device.harnesses.map(info => info.subscriptionBroker)).toEqual([true, true])

    let start!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    const download = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(installer, "ensureHarness").mockImplementation(async (store, harness) => {
      if (harness === "claude_code") return claude
      start()
      await download
      return installFake(store, harness, codex)
    })
    const read = vi.spyOn(probe, "probeHarnessModels").mockResolvedValue(null)
    rmSync(binary)
    clock.mockReturnValue(5 * 60_000)
    const refresh = device.refresh(trigger)
    await started
    const pending = device.harnesses
    rmSync(claude)
    clock.mockReturnValue(10 * 60_000)
    await device.refresh("scheduled")
    const missing = device.harnesses
    const runner = device.runner
    release()
    await refresh

    expect(runner?.harnesses.map(info => info.state)).toEqual(["not_installed", "not_installed"])
    expect.soft(pending.map(info => info.subscriptionBroker)).toEqual([true, undefined])
    expect.soft(missing.map(info => info.subscriptionBroker)).toEqual([undefined, undefined])
    expect(missing[0].subscriptionModelCatalogue).toBeUndefined()
    for (const info of missing) expect(info).toMatchObject({ installed: true, subscriptionPreflight: "cli_missing" })
    expect(device.harnesses.map(info => info.subscriptionBroker)).toEqual([undefined, true])
    expect(device.harnesses[1].subscriptionPreflight).toBeUndefined()
    expect(read.mock.calls.map(([harness]) => harness).sort()).toEqual(["claude_code", "codex"])
  })

  async function holdRemovalScan(device: HarnessInventory, binary: string) {
    const { started, release } = holdNextDockerCheck()
    rmSync(binary)
    vi.spyOn(Date, "now").mockReturnValueOnce(Date.now() + 5 * 60_000)
    const scan = device.refresh("scheduled")
    await waitFor(() => existsSync(started))
    return { scan, release: () => writeFileSync(release, "") }
  }

  it("redetect reports the removal found by a later scheduled scan still checking Docker", async () => {
    const store = { root: tempDir() }
    const claude = installFake(store, "claude_code", fakeCli("claude_code"))
    installFake(store, "codex", fakeCli("codex"))
    const device = await localInventory(store)
    let finish!: (models: null) => void
    const models = new Promise<null>(resolve => { finish = resolve })
    const read = vi.spyOn(probe, "probeHarnessModels").mockReturnValue(models)
    const receipt = device.refresh("redetect")!.then(() => device.harnesses)
    await waitFor(() => read.mock.calls.length === 2)
    const { scan, release } = await holdRemovalScan(device, claude)
    finish(null)
    setImmediate(release)
    const reported = await receipt
    const sendSeparateReport = await scan
    expect(reported[0].subscriptionBroker).toBeUndefined()
    expect(reported[0].subscriptionPreflight).toBe("cli_missing")
    expect(reported[1].subscriptionBroker).toBe(true)
    expect(sendSeparateReport).toBe(false)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("keeps a completed install when an older scan finishes checking Docker", async () => {
    const store = { root: tempDir() }
    const claude = installFake(store, "claude_code", fakeCli("claude_code"))
    const device = await localInventory(store)
    let finish!: (binary: string) => void
    const download = new Promise<string>(resolve => { finish = resolve })
    vi.spyOn(installer, "ensureHarness").mockImplementation(async (_, harness) => harness === "codex" ? download : claude)
    vi.spyOn(probe, "probeHarnessModels").mockResolvedValue(null)
    const refresh = device.refresh("scheduled")

    const { scan, release } = await holdRemovalScan(device, claude)
    finish(installFake(store, "codex", fakeCli("codex")))
    await refresh
    release()
    await scan
    expect(device.harnesses.map(info => info.subscriptionBroker)).toEqual([undefined, true])
  })

  it("a completed background install rechecks the broker without waiting for anything else", async () => {
    const server = new MemoryServer(), link = server.link()
    link.nativeContext = vi.fn(async () => { throw new Error("no subscription login in preflight") })
    link.prepareRunToolApproval = vi.fn(async () => { throw new Error("no run in preflight") })
    const cli = { codex: fakeCli("codex"), claude_code: fakeCli("claude_code") }
    let release!: () => void
    const download = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(installer, "ensureHarness").mockImplementation(async (store, harness) => {
      await download
      return installFake(store, harness, cli[harness])
    })
    const daemon = new Daemon({ dataDir: tempDir(), flavor: "dev", link, credential: "fixture",
      modelProbe: true, log: createLogger({ level: "silent" }) })
    daemons.push(daemon)
    await daemon.start()
    const initial = await waitFor(() => server.reports[0])
    expect(initial.harnesses?.filter(info => info.subscriptionPreflight === "cli_missing")).toHaveLength(2)
    // These version-only CLIs return no models. Installation still changes readiness.
    release()
    const ready = await waitFor(() => server.reports.find(report => report.harnesses?.filter(info => info.subscriptionBroker).length === 2))
    expect(ready.harnesses).toEqual(daemon.status().harnesses)
    for (const harness of ["codex", "claude_code"] as const) {
      const report = daemon.status().harnesses.find(info => info.harness === harness)
      expect(report?.subscriptionBroker).toBe(true)
      expect(report?.subscriptionPreflight).toBeUndefined()
      expect(cli[harness].calls().map(call => call.args)).toEqual([expect.any(Array), ["--version"]])
    }
    expect(link.nativeContext).not.toHaveBeenCalled()
    expect(link.prepareRunToolApproval).not.toHaveBeenCalled()
  })
})

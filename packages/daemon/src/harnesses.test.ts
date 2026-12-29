import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { arch, platform, tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import * as installer from "./harness-install"
import { HarnessInventory, type HarnessOptions } from "./harnesses"
import { createLogger } from "./log"
import * as probe from "./model-probe"

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harnesses-"))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function inventory(options: Partial<HarnessOptions> = {}, platform = "linux-x64") {
  const device = new HarnessInventory({ dataDir: root, ...options }, {
    store: { root, platform }, log: createLogger({ level: "silent" }),
    adapters: new Set(["claude_code", "codex"]),
    computerBroker: false, toolApproval: false, nativeContext: false,
  })
  await device.start()
  return device
}

describe("device harness inventory", () => {
  it("offers pinned builds before installation and reports the actual runner state independently of PATH agents", async () => {
    vi.stubEnv("PATH", root)
    writeFileSync(join(root, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    const device = await inventory()
    const { claude_code, codex } = installer.HARNESS_PINS.harnesses
    expect(device.harnesses).toMatchObject([
      { harness: "claude_code", installed: true, version: claude_code.version },
      { harness: "codex", installed: true, version: codex.version },
    ])
    expect(device.runner).toEqual({
      os: platform(), arch: arch(), freeDiskBytes: expect.any(Number), docker: false,
      harnesses: [
        { harness: "claude_code", state: "not_installed", version: claude_code.version },
        { harness: "codex", state: "not_installed", version: codex.version },
      ],
    })
    expect(device.runner!.freeDiskBytes).toBeGreaterThan(0)
  })

  it("never installs or probes an unsupported build", async () => {
    const install = vi.spyOn(installer, "ensureHarness")
    const device = await inventory({ modelProbe: true }, "win32-x64")
    await device.refresh("scheduled")
    expect(device.harnesses.map(info => info.installed)).toEqual([false, false])
    expect(install).not.toHaveBeenCalled()
  })

  it("probes newly offered CLIs even when redetect overlaps a scheduled probe of an empty list", async () => {
    const device = await inventory({ harnesses: [], modelProbe: true, harnessBinaries: { codex: "fixture", claude_code: "fixture" } })
    vi.spyOn(probe, "probeHarnessModels").mockImplementation(async harness => harness === "codex"
      ? probe.parseCodexModelList({ data: [{ id: "fresh" }] }) : null)
    await Promise.all([device.refresh("scheduled"), device.refresh("redetect")])
    expect(device.harnesses.find(info => info.harness === "codex")?.models).toEqual(["fresh"])
  })

  it("checks installations every five minutes and only rechecks Docker when they change", async () => {
    vi.stubEnv("PATH", root)
    writeFileSync(join(root, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    const clock = vi.spyOn(Date, "now").mockReturnValue(0)
    const device = await inventory({ modelProbe: false })
    clock.mockReturnValue(5 * 60_000)
    await device.refresh("scheduled")
    expect(device.runner?.docker).toBe(false)
    vi.spyOn(installer, "managedHarnessReport").mockReturnValue([{ harness: "codex", state: "installed", version: "new" }])
    clock.mockReturnValue(10 * 60_000 - 1)
    await device.refresh("scheduled")
    expect(device.runner?.docker).toBe(false)
    clock.mockReturnValue(10 * 60_000)
    await device.refresh("scheduled")
    expect(device.runner?.docker).toBe(true)
    expect(device.harnesses).toMatchObject([{ harness: "codex", version: "new" }])
  })

  it("joins overlapping refreshes and keeps each CLI's last success when the other probe fails", async () => {
    const device = await inventory({ modelProbe: true, harnessBinaries: { codex: "codex", claude_code: "claude" } })
    const started = Date.now()
    const clock = vi.spyOn(Date, "now").mockReturnValue(started)
    let failing = "codex"
    const read = vi.spyOn(probe, "probeHarnessModels").mockImplementation(async harness => {
      if (harness === failing) throw new Error("probe failed")
      return { models: [harness], modelSlots: [{ slot: harness, model: harness, name: harness }] }
    })
    await Promise.all([device.refresh("scheduled"), device.refresh("redetect")])
    expect(read).toHaveBeenCalledTimes(2)
    expect(device.harnesses.map(info => info.models)).toEqual([["claude_code"], undefined])
    failing = "claude_code"
    clock.mockReturnValue(started + 6 * 3600_000 - 1)
    await device.refresh("scheduled")
    expect(read).toHaveBeenCalledTimes(2)
    clock.mockReturnValue(started + 6 * 3600_000)
    await device.refresh("scheduled")
    expect(device.harnesses.map(info => info.models)).toEqual([["claude_code"], ["codex"]])
  })
})

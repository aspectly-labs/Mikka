import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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

  it("reports a new installation during overlapping refreshes without launching the CLI", async () => {
    const read = vi.spyOn(probe, "probeHarnessModels")
    const install = vi.spyOn(installer, "ensureHarness")
    const clock = vi.spyOn(Date, "now").mockReturnValue(0)
    const device = await inventory({ modelProbe: true, harnessBinaries: { codex: "fixture", claude_code: "fixture" } })
    const reports = vi.spyOn(installer, "managedHarnessReport")
      .mockReturnValueOnce([{ harness: "codex", state: "installed", version: "old" }])
      .mockReturnValue([{ harness: "codex", state: "installed", version: "new" }])
    // Complete the older Docker check last. Neither its install list nor its
    // availability result may replace the manual refresh.
    const release = join(root, "release")
    vi.stubEnv("PATH", root)
    writeFileSync(join(root, "docker"), `#!/bin/sh\nwhile [ ! -f "${release}" ]; do /bin/sleep 0.01; done\nexit 0\n`, { mode: 0o755 })
    clock.mockReturnValue(5 * 60_000)
    const scheduled = device.refresh("scheduled")
    try {
      expect(scheduled).toBeInstanceOf(Promise)
      vi.stubEnv("PATH", join(root, "empty"))
      await device.refresh("redetect")
      expect(reports).toHaveBeenCalledTimes(2)
      expect(device.harnesses[0]?.version).toBe("new")
    } finally { writeFileSync(release, "") }
    expect(await scheduled).toBe(false)
    expect(device.runner?.docker).toBe(false)
    expect(device.harnesses).toMatchObject([{ harness: "codex", installed: true, version: "new" }])
    expect(device.harnesses[0]?.models).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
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

  it("cannot run a local model probe on startup, redetection or the next scheduled scan", async () => {
    const binary = join(root, "test-cli")
    const marker = join(root, "started")
    writeFileSync(binary, `#!/bin/sh\necho started > "${marker}"\n`, { mode: 0o755 })
    const read = vi.spyOn(probe, "probeHarnessModels")
    const started = Date.now()
    const clock = vi.spyOn(Date, "now").mockReturnValue(started)
    const device = await inventory({ modelProbe: true, harnessBinaries: { codex: binary, claude_code: binary } })
    await Promise.all([device.refresh("scheduled"), device.refresh("redetect")])
    clock.mockReturnValue(started + 6 * 3600_000)
    await device.refresh("scheduled")
    expect(device.harnesses.map(info => info.harness)).toEqual(["claude_code", "codex"])
    expect(device.harnesses.map(info => info.models)).toEqual([undefined, undefined])
    expect(read).not.toHaveBeenCalled()
    expect(existsSync(marker)).toBe(false)
  })
})

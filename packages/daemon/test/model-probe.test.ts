// The models each harness CLI offers, asked of the CLI (model-probe.ts), with
// the real answers of the pinned CLIs as fixtures: Codex 0.163.0's app-server
// `model/list` and Claude Code 2.1.309's stream-json `initialize` response,
// both captured with an empty home (no account; the initialize response's
// account and other fields were removed, only `models` kept).
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { EventEmitter } from "node:events"
import { randomUUID } from "node:crypto"
import { PassThrough } from "node:stream"
import type { spawn } from "node:child_process"

import { daemonStatusSchema } from "@mikka/protocol"
import { afterEach, describe, expect, it } from "vitest"

import { runCli } from "../src/cli"
import { Daemon } from "../src/main"
import { parseClaudeInitialize, parseCodexModelList, probeHarnessModels, sweepModelProbeHomes } from "../src/model-probe"
import { MemoryServer } from "./memory-server"
import { cleanupTempDirs, tempDir, waitFor } from "./helpers"

const FIXTURES = resolve(import.meta.dirname, "fixtures")
const codexAnswer = JSON.parse(readFileSync(join(FIXTURES, "codex-0.163.0-model-list.json"), "utf8"))
const claudeAnswer = JSON.parse(readFileSync(join(FIXTURES, "claude-code-2.1.309-initialize.json"), "utf8"))

afterEach(() => cleanupTempDirs())

describe("parsing what the CLIs answer", () => {
  it("Codex: every visible model of model/list, by id, with the one Codex marks default", () => {
    const report = parseCodexModelList(codexAnswer.result)!
    expect(report.models).toEqual(codexAnswer.result.data.filter((m: { hidden: boolean }) => !m.hidden).map((m: { id: string }) => m.id))
    expect(report.modelSlots![0]).toEqual({ slot: "gpt-6.1-sol", model: "gpt-6.1-sol", name: "GPT-6.1-Sol" })
    expect(report.defaultModelSlot).toBe(codexAnswer.result.data.find((m: { isDefault: boolean }) => m.isDefault).id)
  })

  it("Codex: hidden models stay out, and no default is invented when none is marked", () => {
    const data = codexAnswer.result.data.map((m: Record<string, unknown>, index: number) => ({ ...m, isDefault: false, hidden: index > 1 }))
    const report = parseCodexModelList({ data, nextCursor: null })!
    expect(report.models).toEqual(data.slice(0, 2).map((m: { id: string }) => m.id))
    expect(report.defaultModelSlot).toBeUndefined()
  })

  it("Claude Code: each alias it accepts, the model it resolves to, and its own `default` alias as the default", () => {
    const models = claudeAnswer.response.response.models as { value: string; resolvedModel: string; displayName: string }[]
    const report = parseClaudeInitialize(claudeAnswer.response.response)!
    expect(report.models).toEqual(models.map(m => m.value))
    expect(report.modelSlots).toEqual(models.map(m => ({ slot: m.value, model: m.resolvedModel, name: m.displayName })))
    expect(report.defaultModelSlot).toBe("default")
    const withoutDefault = parseClaudeInitialize({ models: models.filter(m => m.value !== "default") })!
    expect(withoutDefault.defaultModelSlot).toBeUndefined()
  })

  it("an answer without models is no report, never a stand-in list", () => {
    for (const answer of [null, {}, { data: [] }, { data: "x" }, { data: [{ hidden: false }] }]) expect(parseCodexModelList(answer)).toBeNull()
    for (const answer of [null, {}, { models: [] }, { models: [{ displayName: "x" }] }]) expect(parseClaudeInitialize(answer)).toBeNull()
  })
})

/** A stand-in CLI that speaks the real protocol with the captured answer, and notes the home it ran in. */
function fakeCli(dir: string, harness: "codex" | "claude_code", options: { silent?: boolean; answer?: object } = {}) {
  const path = join(dir, `fake-${harness}.mjs`)
  const homes = join(dir, `${harness}-homes.log`)
  const answer = options.answer ?? (harness === "codex" ? codexAnswer : claudeAnswer)
  writeFileSync(path, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs"
appendFileSync(${JSON.stringify(homes)}, process.env.HOME + "\\n")
writeFileSync(${JSON.stringify(join(dir, `${harness}.pid`))}, String(process.pid))
writeFileSync(process.env.HOME + "/written-by-cli", "x")
if (${options.silent ? "true" : "false"}) setInterval(() => {}, 1000)
let buffer = ""
process.stdin.on("data", chunk => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf("\\n")) >= 0) {
    const message = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1)
    if (${options.silent ? "true" : "false"}) continue
    if (message.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: { userAgent: "fake" } }) + "\\n")
    else if (message.id === 2 && message.method === "model/list") process.stdout.write(JSON.stringify(${JSON.stringify({ ...answer, id: 2 })}) + "\\n")
    else if (message.type === "control_request") process.stdout.write(JSON.stringify(${JSON.stringify(answer)}) + "\\n")
  }
})
`)
  chmodSync(path, 0o755)
  return { path, homes: () => existsSync(homes) ? readFileSync(homes, "utf8").trim().split("\n") : [] }
}

describe("probing a CLI", () => {
  it("uses a direct kill for a PID-less spawn fixture and does not signal the daemon's process group", async () => {
    const scratch = tempDir()
    const events = new EventEmitter()
    const child = Object.assign(events, {
      pid: undefined, exitCode: null as number | null, signalCode: null,
      stdin: new PassThrough(), stdout: new PassThrough(),
      kill(signal: string) {
        expect(signal).toBe('SIGKILL')
        this.exitCode = 0
        events.emit('exit', 0, null)
        return true
      },
    })
    child.stdin.on('data', () => child.stdout.write(JSON.stringify(claudeAnswer) + '\n'))
    const spawnImpl = (() => child) as unknown as typeof spawn
    expect(await probeHarnessModels('claude_code', 'fixture', { scratchDir: scratch, spawnImpl }))
      .toEqual(parseClaudeInitialize(claudeAnswer.response.response))
    expect(readdirSync(scratch)).toEqual([])
  })

  it("runs it in a throwaway home under the scratch dir, never the person's, and removes that home", async () => {
    const dir = tempDir(), scratch = tempDir()
    for (const harness of ["codex", "claude_code"] as const) {
      const cli = fakeCli(dir, harness)
      const report = await probeHarnessModels(harness, cli.path, { scratchDir: scratch })
      expect(report?.defaultModelSlot).toBe(harness === "codex" ? "gpt-6.1-sol" : "default")
      const [home] = cli.homes()
      expect(home.startsWith(scratch)).toBe(true)
      expect(home).not.toBe(process.env.HOME)
      expect(existsSync(home)).toBe(false)
    }
    expect(readdirSync(scratch)).toEqual([])
  })

  it("hands the answer back only once the CLI has exited, so its home is never removed under it", async () => {
    const dir = tempDir(), scratch = tempDir()
    for (const options of [{}, { silent: true }]) {
      const cli = fakeCli(dir, "codex", options)
      await probeHarnessModels("codex", cli.path, { scratchDir: scratch, timeoutMs: 500 })
      const pid = Number(readFileSync(join(dir, "codex.pid"), "utf8"))
      expect(() => process.kill(pid, 0)).toThrow()
      expect(readdirSync(scratch)).toEqual([])
    }
  })

  it("a CLI that exits without answering gives no report", async () => {
    const dir = tempDir(), scratch = tempDir()
    const path = join(dir, "gone.mjs")
    writeFileSync(path, "#!/usr/bin/env node\nprocess.exit(3)\n")
    chmodSync(path, 0o755)
    expect(await probeHarnessModels("claude_code", path, { scratchDir: scratch })).toBeNull()
    expect(await probeHarnessModels("claude_code", join(dir, "missing"), { scratchDir: scratch })).toBeNull()
    expect(readdirSync(scratch)).toEqual([])
  })

  it("at start, removes the probe homes a killed daemon left, and nothing else", () => {
    const scratch = tempDir()
    for (const name of ["model-probe-abc", "model-probe-def/nested", "runs", "keep-model-probe-x"]) mkdirSync(join(scratch, name), { recursive: true })
    sweepModelProbeHomes(scratch)
    expect(readdirSync(scratch).sort()).toEqual(["keep-model-probe-x", "runs"])
    sweepModelProbeHomes(join(scratch, "absent"))
  })

  it("a CLI that never answers gives no report after the timeout", async () => {
    const dir = tempDir(), scratch = tempDir()
    const cli = fakeCli(dir, "codex", { silent: true })
    expect(await probeHarnessModels("codex", cli.path, { scratchDir: scratch, timeoutMs: 500 })).toBeNull()
    expect(readdirSync(scratch)).toEqual([])
  })
})

describe("the device report", () => {
  const daemons: Daemon[] = []
  afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.stop() })

  it("redetect replaces the whole CLI catalogue, including an omitted default, and keeps it on an empty reply", async () => {
    const dir = tempDir()
    const codex = fakeCli(dir, "codex"), claude = fakeCli(dir, "claude_code")
    const server = new MemoryServer("device-models")
    const link = server.link()
    let pending: string | undefined
    // 重新检测 reaches the device on a push: the next commands read names it.
    const read = link.fetchCommands.bind(link)
    link.fetchCommands = async (deviceId, wait, options) => {
      if (pending) {
        options?.onUpdates?.({ deviceCommands: [{ id: pending, kind: "redetect" }] })
        pending = undefined
      }
      return read(deviceId, wait, options)
    }
    const daemon = await new Daemon({
      dataDir: tempDir(), flavor: "dev", link, credential: "cred",
      harnesses: [{ harness: "codex", installed: true, version: "fake" }, { harness: "claude_code", installed: true, version: "fake" }],
      harnessBinaries: { codex: codex.path, claude_code: claude.path }, modelProbe: true,
    }).start()
    daemons.push(daemon)
    const last = await waitFor(() => server.reports.find(report => report.harnesses?.filter(info => info.defaultModelSlot).length === 2))
    const codexInfo = last.harnesses!.find(info => info.harness === "codex")!
    const claudeInfo = last.harnesses!.find(info => info.harness === "claude_code")!
    expect(codexInfo.models).toEqual(parseCodexModelList(codexAnswer.result)!.models)
    expect(codexInfo.defaultModelSlot).toBe(codexAnswer.result.data[0].id)
    expect(claudeInfo.modelSlots?.map(slot => slot.slot)).toEqual(parseClaudeInitialize(claudeAnswer.response.response)!.models)
    expect(claudeInfo.defaultModelSlot).toBe("default")
    const next = codexAnswer.result.data[1]
    for (const data of [[next], []]) {
      fakeCli(dir, "codex", { answer: { result: { data } } })
      const id = randomUUID()
      pending = id
      server.pushWork(server.deviceId)
      const receipt = await waitFor(() => server.reports.find(report => report.completedDeviceCommands?.includes(id)))
      expect(receipt.completedDeviceCommands).toEqual([id])
      let output = ""
      expect(await runCli(["daemon", "status", "--data-dir", daemon.paths.dataDir], {
        out: line => { output = line }, err: line => { throw new Error(line) },
      })).toBe(0)
      const status = daemonStatusSchema.parse(JSON.parse(output))
      for (const harnesses of [status.harnesses, receipt.harnesses!]) {
        const info = harnesses.find(item => item.harness === "codex")
        expect(info).toMatchObject({ models: [next.id], modelSlots: [{ slot: next.id, model: next.model, name: next.displayName }] })
        expect.soft(info).not.toHaveProperty("defaultModelSlot")
      }
    }
    expect(codex.homes()).toHaveLength(3)
    expect(claude.homes()).toHaveLength(3)
  }, 30_000)

  // A cloud machine (hostedSubscriptions) probes its own CLIs too, so its report says which models its runs may use.
  it.skipIf(process.getuid?.() === 0 || process.platform !== "linux")("a cloud machine's report carries the models its CLI reported", async () => {
    const dir = tempDir()
    const claude = fakeCli(dir, "claude_code")
    const server = new MemoryServer("cloud-models")
    const link = Object.assign(server.link(), {
      nativeContext: async () => { throw new Error("no run in this test") },
    })
    const daemon = await new Daemon({ dataDir: tempDir(), flavor: "dev", link, credential: "cred", hostedSubscriptions: true,
      harnessBinaries: { claude_code: claude.path }, quotaSource: null, modelProbe: true }).start()
    daemons.push(daemon)
    const info = await waitFor(() => server.reports.at(-1)?.harnesses?.find(item => item.harness === "claude_code" && item.modelSlots?.length))
    expect(info.modelSlots?.map(slot => slot.slot)).toEqual(parseClaudeInitialize(claudeAnswer.response.response)!.models)
    expect(claude.homes().length).toBeGreaterThan(0)
  }, 30_000)
})

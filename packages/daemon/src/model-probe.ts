// The models each harness CLI offers, asked of the CLI itself (Alex, 2026-11-02:
// model lists come only from what a CLI or the daemon reported, never from a
// list written here):
// - Codex: its app-server's `model/list` (JSON-RPC over stdio), the catalogue
//   Codex's own model picker shows, with the entry it marks `isDefault`.
// - Claude Code: the `models` of its stream-json `initialize` control response,
//   the list its SDK exposes as `supportedModels()`; each `value` is a model
//   alias (slot) the CLI accepts, `resolvedModel` what it maps to, and the
//   entry whose value is Claude Code's own `default` alias is its default.
// Hosted probes use a throwaway home. Device CLI discovery uses the system
// user's existing configuration and returns only model capabilities.
import { spawn } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { stopGroup } from "./process-group"

import { harnessInfoSchema, type HarnessInfo } from "@mikka/protocol"
import { buildChildEnv } from "./env"
import { assertSafeAbsolutePath } from "./safe-path"

/** What a probe adds to a harness's report (`@mikka/protocol` harnessInfoSchema). */
export type ModelReport = Pick<HarnessInfo, "models" | "modelSlots" | "defaultModelSlot">

type ModelSlot = NonNullable<HarnessInfo["modelSlots"]>[number]
const effort = harnessInfoSchema.shape.modelSlots.unwrap().element.shape.defaultEffort.unwrap()

function modelEfforts(raw: unknown, selected?: unknown): Pick<ModelSlot, "efforts" | "defaultEffort"> {
  if (!Array.isArray(raw)) return {}
  const supported = new Set<NonNullable<ModelSlot["defaultEffort"]>>()
  for (const item of raw) {
    const parsed = effort.safeParse(typeof item === "object" && item ? item.reasoningEffort : item)
    if (parsed.success) supported.add(parsed.data)
  }
  if (!supported.size) return {}
  const current = effort.safeParse(selected)
  return { efforts: [...supported], ...(current.success && supported.has(current.data) ? { defaultEffort: current.data } : {}) }
}

const MAX = 500
const text = (value: unknown, max: number) => typeof value === "string" && value.trim() && value.trim().length <= max ? value.trim() : null

function report(slots: ModelSlot[], defaultSlot: string | null): ModelReport | null {
  const seen = new Set<string>()
  // The protocol refuses an `auto` slot (#537); nothing else is filtered by name.
  const unique = slots.filter(slot => slot.slot !== "auto" && !seen.has(slot.slot) && seen.add(slot.slot)).slice(0, MAX)
  if (!unique.length) return null
  return {
    models: unique.map(slot => slot.slot),
    modelSlots: unique,
    ...(defaultSlot && unique.some(slot => slot.slot === defaultSlot) ? { defaultModelSlot: defaultSlot } : {}),
  }
}

/** Codex app-server `model/list` result: `{ data: Model[] }`. Hidden models stay out, as in Codex's own picker. */
export function parseCodexModelList(result: unknown): ModelReport | null {
  const data = (result as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return null
  const slots: ModelSlot[] = []
  let defaultSlot: string | null = null
  for (const entry of data as Record<string, unknown>[]) {
    if (!entry || entry.hidden === true) continue
    const slot = text(entry.id, 128) ?? text(entry.model, 128)
    if (!slot) continue
    slots.push({ slot, model: text(entry.model, 128) ?? slot, name: text(entry.displayName, 200) ?? slot, ...modelEfforts(entry.supportedReasoningEfforts, entry.defaultReasoningEffort) })
    if (entry.isDefault === true && !defaultSlot) defaultSlot = slot
  }
  return report(slots, defaultSlot)
}

/** Claude Code stream-json `initialize` response: `{ models: { value, resolvedModel?, displayName? }[] }`. */
export function parseClaudeInitialize(response: unknown): ModelReport | null {
  const models = (response as { models?: unknown } | null)?.models
  if (!Array.isArray(models)) return null
  const slots: ModelSlot[] = []
  for (const entry of models as Record<string, unknown>[]) {
    const slot = text(entry?.value, 128)
    if (!slot) continue
    slots.push({ slot, model: text(entry.resolvedModel, 128) ?? slot, name: text(entry.displayName, 200) ?? slot, ...modelEfforts(entry.supportedEffortLevels) })
  }
  // Claude Code lists its own default as the alias `default` (its `--model default`).
  return report(slots, slots.some(slot => slot.slot === "default") ? "default" : null)
}

/** Cursor / Grok Build ACP `session/new` response: supports standard `configOptions` (category/id === "model") and `models.availableModels`. */
export function parseCursorSessionModels(response: unknown): ModelReport | null {
  if (!response || typeof response !== "object") return null
  const body = response as Record<string, unknown>
  const slots: ModelSlot[] = []
  let defaultSlot: string | null = null

  const configOptions = Array.isArray(body.configOptions) ? body.configOptions : []
  for (const option of configOptions as Record<string, unknown>[]) {
    if (!option || (option.category !== "model" && option.id !== "model")) continue
    const currentValue = text(option.currentValue, 128)
    const rawOptions = Array.isArray(option.options) ? option.options : []
    const flattened: Record<string, unknown>[] = []
    for (const item of rawOptions as Record<string, unknown>[]) {
      if (item && Array.isArray(item.options)) {
        for (const grouped of item.options as Record<string, unknown>[]) flattened.push(grouped)
      } else if (item) {
        flattened.push(item)
      }
    }
    for (const entry of flattened) {
      const slot = text(entry?.value, 128)
      if (!slot) continue
      slots.push({ slot, model: slot, name: text(entry.name, 200) ?? slot })
    }
    if (currentValue && !defaultSlot) defaultSlot = currentValue
  }

  if (!slots.length && body.models && typeof body.models === "object") {
    const modelsObj = body.models as Record<string, unknown>
    const available = Array.isArray(modelsObj.availableModels) ? modelsObj.availableModels : []
    for (const entry of available as Record<string, unknown>[]) {
      const slot = text(entry?.modelId, 128) ?? text(entry?.id, 128)
      if (!slot) continue
      slots.push({ slot, model: slot, name: text(entry.name, 200) ?? slot })
    }
    defaultSlot = text(modelsObj.currentModelId, 128)
  }

  return report(slots, defaultSlot)
}

export type ProbedHarness = "codex" | "claude_code" | "cursor"
/** Never substitute an auto-installed binary for an explicit system CLI. */
export function installedBinary(harness: "codex" | "claude_code", override?: string) {
  const name = harness === "codex" ? "codex" : "claude"
  const candidates = override ? [override] : (process.env.PATH ?? "").split(delimiter)
    .filter(isAbsolute).map(dir => join(dir, process.platform === "win32" ? name + ".exe" : name))
  return candidates.find(file => {
    if (!isAbsolute(file)) return false
    const info = statSync(file, { throwIfNoEntry: false })
    return info?.isFile() && (process.platform === "win32" || Boolean(info.mode & 0o111))
  })
}

export function localCliEnvironment(harness: ProbedHarness, env = buildChildEnv()) {
  if (harness === "cursor") {
    const extra: Record<string, string> = {}
    for (const key of ["CURSOR_CONFIG_DIR", "CURSOR_DATA_DIR"] as const) {
      const dir = process.env[key]
      if (dir && isAbsolute(dir)) extra[key] = dir
    }
    return { ...env, ...extra }
  }
  const key = harness === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"
  const home = process.env[key]
  return { ...env, ...(home && isAbsolute(home) ? { [key]: home } : {}) }
}

export interface ProbeOptions {
  /** Where the throwaway home is made; the daemon's data dir. */
  scratchDir: string
  localCli?: true
  timeoutMs?: number
  spawnImpl?: typeof spawn
}

const HOME_PREFIX = "model-probe-"

/**
 * Removes probe homes a crashed or killed daemon left behind. Run at daemon
 * start, before any probe: only `model-probe-*` dirs directly in `scratchDir`.
 */
export function sweepModelProbeHomes(scratchDir: string) {
  if (
    typeof scratchDir !== "string" ||
    !scratchDir ||
    scratchDir.includes("\0") ||
    !isAbsolute(scratchDir) ||
    scratchDir.split(/[\\/]/).includes("..")
  ) {
    return
  }
  const safeScratch = assertSafeAbsolutePath(scratchDir, "model probe scratchDir")
  let names: string[]
  try {
    names = readdirSync(safeScratch)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return
    throw error
  }
  for (const name of names) {
    if (name.startsWith(HOME_PREFIX) && !name.includes("/") && !name.includes("\\") && !name.includes("..")) {
      rmSync(resolve(safeScratch, name), { recursive: true, force: true })
    }
  }
}

/** Ask one harness CLI for its models. Null when it does not answer in time or answers nothing usable. */
export async function probeHarnessModels(harness: ProbedHarness, binary: string, options: ProbeOptions): Promise<ModelReport | null> {
  const safeScratch = assertSafeAbsolutePath(options.scratchDir, "model probe scratchDir")
  if (options.localCli) return exchange(harness, binary, safeScratch, options)
  const home = mkdtempSync(join(safeScratch, HOME_PREFIX))
  try {
    return await exchange(harness, binary, home, options)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function cursorProbeArgs(binary: string): string[] {
  const base = binary.split(/[/\\]/).pop() ?? binary
  if (base === "grok" || base === "grok.exe") return ["agent", "stdio"]
  return ["--sandbox", "disabled", "acp"]
}

function exchange(harness: ProbedHarness, binary: string, home: string, options: ProbeOptions): Promise<ModelReport | null> {
  if (!binary || binary.includes("\0") || binary.split(/[\\/]/).includes("..")) return Promise.resolve(null)
  let safeHome: string
  let safeBinary: string
  try {
    safeHome = assertSafeAbsolutePath(home, "model probe home")
    safeBinary = options.spawnImpl ? (isAbsolute(binary) ? resolve(binary) : binary) : assertSafeAbsolutePath(binary, "model probe binary")
  } catch {
    return Promise.resolve(null)
  }
  const args = harness === "codex"
    ? ["app-server"]
    : harness === "cursor"
      ? cursorProbeArgs(safeBinary)
      : ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
  const env = options.localCli
    ? localCliEnvironment(harness)
    : {
        PATH: process.env.PATH ?? "",
        HOME: safeHome,
        CODEX_HOME: safeHome,
        CLAUDE_CONFIG_DIR: join(safeHome, ".claude"),
        ...(harness === "cursor" ? { CURSOR_CONFIG_DIR: join(safeHome, ".cursor"), CURSOR_DATA_DIR: join(safeHome, ".cursor") } : {}),
        LANG: process.env.LANG ?? "C.UTF-8",
      }
  return new Promise(resolvePromise => {
    const child = (options.spawnImpl ?? spawn)(safeBinary, args, { env, cwd: safeHome, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"] })
    let result: ModelReport | null | undefined
    let stopping: Promise<void> | undefined
    const stop = () => stopping ??= Promise.resolve().then(() => stopGroup(child, 0))
    // Wait for close, including inherited stdio, after killing the isolated
    // group. A JS launcher can have a native app-server descendant; neither
    // may survive into the template snapshot or write into a removed HOME.
    const done = () => { clearTimeout(timer); resolvePromise(result ?? null) }
    const finish = (value: ModelReport | null) => {
      if (result !== undefined) return
      result = value
      child.stdout?.removeAllListeners("data")
      void stop()
    }
    const timer = setTimeout(() => finish(null), options.timeoutMs ?? 20_000)
    const send = (message: unknown) => { try { child.stdin?.write(`${JSON.stringify(message)}\n`) } catch { finish(null) } }
    // A spawn error has no process to wait for.
    child.on("error", () => { finish(null); if (child.pid === undefined) done() })
    child.on("exit", () => {
      if (result === undefined) result = null
      void stop().then(() => { if (child.pid === undefined) done() })
    })
    child.on("close", () => { void stop().then(done) })
    let buffer = ""
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8")
      if (buffer.length > 4_000_000) return finish(null)
      let newline: number
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        let message: Record<string, unknown>
        try { message = JSON.parse(line) } catch { continue }
        if (harness === "codex") {
          if (message.id === 1) {
            send({ method: "initialized" })
            send({ id: 2, method: "model/list", params: { includeHidden: false } })
          } else if (message.id === 2) finish(message.error ? null : parseCodexModelList(message.result))
        } else if (harness === "cursor") {
          if (message.id === 1) {
            if (message.error) finish(null)
            else send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: safeHome, mcpServers: [] } })
          } else if (message.id === 2) finish(message.error ? null : parseCursorSessionModels(message.result))
        } else if (message.type === "control_response") {
          const body = message.response as { subtype?: string; response?: unknown } | undefined
          finish(body?.subtype === "success" ? parseClaudeInitialize(body.response) : null)
        }
      }
    })
    if (harness === "codex") send({ id: 1, method: "initialize", params: { clientInfo: { name: "mikka-daemon", version: "1" }, capabilities: null } })
    else if (harness === "cursor") send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1, clientInfo: { name: "mikka-daemon", version: "1" }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
    })
    else send({ type: "control_request", request_id: "mikka-model-probe", request: { subtype: "initialize" } })
  })
}

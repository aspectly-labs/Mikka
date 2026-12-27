import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, expect, it } from "vitest"

import { runVerify } from "../src/agents/verify"
import { cleanupTempDirs, tempDir, waitFor } from "./helpers"

afterEach(cleanupTempDirs)

function fixture(command: string) {
  const privateDir = realpathSync(tempDir("verify it's here-"))
  return {
    command,
    worktree: tempDir("work tree-"),
    tmpRoot: join(privateDir, "verify"),
    privateDir,
    pidFile: join(privateDir, "verify.pgid"),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", NODE: process.execPath },
    timeoutMs: 30_000,
  }
}

it("runs in a fresh TMPDIR and preserves the command's shell arguments and quoting", async () => {
  const options = fixture(`printf "%s\\n" "$0" "$#" "$TMPDIR" 'a "quote" $HOME' > result; echo checked`)
  const paths = new Set<string>()
  for (let n = 0; n < 2; n++) {
    expect(await runVerify(options)).toEqual({ exitCode: 0, signal: null, timedOut: false, output: "checked\n" })
    const [shell, count, dir, literal] = readFileSync(join(options.worktree, "result"), "utf8").split("\n")
    expect([shell, count, literal]).toEqual(["/bin/sh", "0", 'a "quote" $HOME'])
    expect(dir.startsWith(join(options.tmpRoot, "verify-"))).toBe(true)
    paths.add(dir)
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(options.pidFile)).toBe(false)
  }
  expect(paths.size).toBe(2)
})

it("never repeats a failing command that removes its temporary files", async () => {
  const options = fixture('echo run >> ran.txt; rm -f "$TMPDIR"/.started-*; echo "<sandbox_violations>literal" >&2; exit 3')
  const result = await runVerify(options)
  expect(readFileSync(join(options.worktree, "ran.txt"), "utf8")).toBe("run\n")
  expect(result).toEqual({ exitCode: 3, signal: null, timedOut: false, output: "<sandbox_violations>literal\n" })
  expect(readdirSync(options.tmpRoot)).toEqual([])
})

it("bounds the output tail and reports a real timeout", async () => {
  const options = fixture("printf '%05000d' 0; exec sleep 30")
  const result = await runVerify({ ...options, timeoutMs: 500 })
  expect(result).toEqual({ exitCode: null, signal: "SIGTERM", timedOut: true, output: "0".repeat(4000) })
  expect(existsSync(options.pidFile)).toBe(false)
  expect(readdirSync(options.tmpRoot)).toEqual([])
})

it("cleans up after a failed spawn", async () => {
  const options = fixture("exit 0")
  const result = await runVerify({ ...options, worktree: join(options.worktree, "missing") })
  expect(result).toMatchObject({ exitCode: null, signal: null, timedOut: false })
  expect(existsSync(options.pidFile)).toBe(false)
  expect(readdirSync(options.tmpRoot)).toEqual([])
})

it("checks the daemon directory before running the command", async () => {
  const options = fixture("touch unexpected-start")
  await expect(runVerify({ ...options, privateDir: join(options.privateDir, "missing") })).rejects.toMatchObject({ code: "ENOENT" })
  expect(existsSync(join(options.worktree, "unexpected-start"))).toBe(false)
  expect(readdirSync(options.tmpRoot)).toEqual([])
})

it("kills the real verification process when its run is cancelled", async () => {
  const options = fixture('exec "$NODE" verify.cjs')
  const script = join(options.worktree, "verify.cjs")
  writeFileSync(script, `const fs = require('node:fs')
process.on('SIGTERM', () => { fs.writeFileSync('stopped', 'stopped'); process.exit(0) })
fs.writeFileSync('started', 'started')
setInterval(() => {}, 1000)`)
  const controller = new AbortController()
  const result = runVerify({ ...options, signal: controller.signal })
  try {
    await waitFor(() => existsSync(join(options.worktree, "started")))
    controller.abort()
    expect(await result).toMatchObject({ exitCode: 0, timedOut: false })
    expect(existsSync(join(options.worktree, "stopped"))).toBe(true)
  } finally {
    controller.abort()
    await result
  }
})

it("refuses to start after cancellation during the stale process check", async () => {
  const options = fixture("touch unexpected-start")
  const controller = new AbortController()
  const result = runVerify({ ...options, signal: controller.signal })
  controller.abort()
  await expect(result).rejects.toMatchObject({ name: "AbortError" })
  expect(existsSync(join(options.worktree, "unexpected-start"))).toBe(false)
  expect(readdirSync(options.tmpRoot)).toEqual([])
})

it.each([true, false])("reaps a stale group only when its command matches this run (%s)", async matches => {
  const options = fixture("exit 0")
  const marker = matches ? options.tmpRoot : tempDir()
  const prior = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)", marker], { detached: true })
  const exited = once(prior, "exit")
  try {
    await once(prior, "spawn")
    writeFileSync(options.pidFile, String(prior.pid))
    expect((await runVerify(options)).exitCode).toBe(0)
    if (matches) expect(await exited).toEqual([null, "SIGKILL"])
    else expect(prior.signalCode).toBeNull()
  } finally {
    prior.kill()
    await exited
  }
})

// Run a repository's verification command once with a fresh per-run TMPDIR.
// Publication separately fences the worktree before and after verification.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { join } from "node:path"

import { spawnCli } from "./child"

interface VerifyOptions {
  command: string
  /** Real path of the worktree. */
  worktree: string
  /** Daemon-only dir; verify gets a fresh temp dir inside it. */
  tmpRoot: string
  /** The daemon's data dir must still resolve at launch. */
  privateDir: string
  /** Daemon-only file for verify's process group id. */
  pidFile: string
  /** Clean env from `buildChildEnv`. */
  env: Record<string, string>
  timeoutMs: number
  signal?: AbortSignal
}

export interface VerifyResult {
  /** Null when killed (timeout, abort) or not started. */
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  /** Last part of stdout and stderr, interleaved. */
  output: string
}

const OUTPUT_TAIL = 4000

export async function runVerify(options: VerifyOptions): Promise<VerifyResult> {
  const { signal } = options
  signal?.throwIfAborted()
  mkdirSync(options.tmpRoot, { recursive: true, mode: 0o700 })
  const marker = realpathSync(options.tmpRoot)
  const tmpDir = mkdtempSync(join(marker, "verify-"))
  try {
    realpathSync(options.privateDir)
    // Carry this run's path as the launch shell's $0. The command itself
    // still gets an ordinary /bin/sh -c invocation, with no extra arguments.
    const child = await spawnCli(
      ["/bin/sh", "-c", 'exec /bin/sh -c "$1"', tmpDir, options.command],
      {
        cwd: options.worktree,
        env: { ...options.env, TMPDIR: tmpDir },
        pidFile: options.pidFile,
        marker,
        signal,
      }
    )
    child.process.stdin.end()
    let output = ""
    for (const stream of [child.process.stdout, child.process.stderr]) {
      stream.setEncoding("utf8")
      stream.on("data", (data: string) => {
        output = (output + data).slice(-OUTPUT_TAIL)
      })
    }
    let timedOut = false
    const abort = () => void child.kill()
    const timer = setTimeout(() => {
      timedOut = true
      abort()
    }, Math.max(0, options.timeoutMs))
    signal?.addEventListener("abort", abort, { once: true })
    // Cancellation can win between the async launch and this listener.
    if (signal?.aborted) abort()
    try {
      const exit = await child.exited
      return { exitCode: exit.code, signal: exit.signal, timedOut, output }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

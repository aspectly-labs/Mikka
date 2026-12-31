// AC4: SIGKILL the headless daemon mid-run, start it again, and the run
// resumes to completion. Both CLI processes use the same loopback HTTP API.
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { defaultRunPolicy } from "@mikka/protocol/agent-policy"
import { execa } from "execa"
import { describe, expect, it } from "vitest"

import { serveDaemonRun } from "./daemon-http.mjs"
import { connectDaemonInDataDir, type DaemonClient } from "../src/rpc/client"
import { cleanupTempDirs, makeRepo, tempDir, waitFor } from "./helpers"
import { MemoryServer } from "./memory-server"

const BIN = resolve(import.meta.dirname, "../bin/mikka.ts")

function spawnDaemon(dataDir: string, origin: string) {
  return execa(process.execPath, [
    "--import", "tsx", BIN, "daemon", "--dev", "--server", origin, "--data-dir", dataDir, "--mock-speed", "20",
  ], { reject: false, stdio: "ignore", cwd: resolve(import.meta.dirname, "..") })
}

async function connect(dataDir: string): Promise<DaemonClient> {
  return waitFor(
    () =>
      connectDaemonInDataDir(dataDir, { name: "t", version: "0" }).catch(
        () => undefined
      ),
    20_000,
    100
  )
}

describe("daemon crash and resume", () => {
  it("resumes a run after SIGKILL", async ({ onTestFinished }) => {
    const repo = await makeRepo()
    const dataDir = tempDir()
    const server = new MemoryServer("sandbox-device")
    const runId = server.queueRun(server.deviceId, {
      policy: defaultRunPolicy(), policyRevision: "a".repeat(64),
      issueId: "sandbox-issue", repoId: "sandbox", remoteUrl: pathToFileURL(repo).href,
      fixture: "long-running", baseBranch: "main", harness: "mock", prompt: "Mock run", verifyCommand: "git diff --check",
    })
    const api = await serveDaemonRun(server.link(), server.deviceId, runId, "sandbox-credential")
    let child = spawnDaemon(dataDir, api.origin)
    onTestFinished(async () => {
      child.kill("SIGKILL")
      await child
      await api.close()
      cleanupTempDirs()
    })
    let client = await connect(dataDir)
    // Use the same issuer check as the installed CLI before the first claim.
    await execa(process.execPath, [
      "--import", "tsx", BIN, "daemon", "login", "--dev", "--server", api.origin, "--data-dir", dataDir,
      "--token", "sandbox-credential",
    ], { cwd: resolve(import.meta.dirname, "..") })
    const account = await waitFor(async () => (await client.request("daemon.status")).ownerId)
    expect(account).toBeTruthy()
    await waitFor(async () => {
      const runs = await client.request("runs.list")
      const run = runs.find(r => r.runId === runId)
      return run?.state === "running" && run.chunks > 10
    })
    client.close()
    child.kill("SIGKILL")
    expect((await child).signal).toBe("SIGKILL")

    child = spawnDaemon(dataDir, api.origin)
    client = await connect(dataDir)
    await waitFor(async () => (await client.request("daemon.status")).ownerId === account)
    const done = await waitFor(
      async () => {
        const runs = await client.request("runs.list")
        const run = runs.find((r) => r.runId === runId)
        return run?.state === "succeeded" ? run : undefined
      },
      20_000,
      100
    )
    await waitFor(() => server.runs.get(runId)?.completion)
    expect(server.runs.get(runId)?.state).toBe("succeeded")
    expect(existsSync(join(done.worktree!, "notes/long-run.md"))).toBe(true)
    client.close()
  }, 60_000)
})

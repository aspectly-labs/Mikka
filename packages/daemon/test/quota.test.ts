import pino from "pino"
import { afterEach, describe, expect, it } from "vitest"

import type { QuotaSnapshot } from "@mikka/protocol"

import { Daemon } from "../src/main"
import { QuotaPoller, type QuotaSource } from "../src/quota/poller"
import { connectDaemonInDataDir } from "../src/rpc/client"
import { MemoryServer } from "../src/server-link"
import { cleanupTempDirs, tempDir } from "./helpers"

const SECRET = "sk-ant-api03-daemonheartbeatleak"
const CLIENT = { name: "test", version: "0" }

describe("QuotaPoller", () => {
  it("turns a thrown read into unknown and strips bearer tokens, vendor keys, and JWTs from the log", async () => {
    const lines: string[] = []
    const jwt = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from('{"sub":"u"}').toString("base64url")}.sig`
    const source: QuotaSource = {
      id: "local_credentials",
      read: async () => {
        throw new Error(`Bearer ${SECRET} sk-live-abcdef ya29.token ghp_abc ${jwt}`)
      },
    }
    const poller = new QuotaPoller(source, {
      log: {
        info(bindings: unknown, message?: string) {
          lines.push(`${message ?? ""} ${JSON.stringify(bindings)}`)
        },
        warn(bindings: unknown, message?: string) {
          lines.push(`${message ?? ""} ${JSON.stringify(bindings)}`)
        },
      } as never,
    })
    await poller.refresh()
    const report = poller.snapshot()
    expect(report.observedAt).not.toBeNull()
    expect(report.quotas.every((quota) => quota.status === "unknown")).toBe(true)
    expect(JSON.stringify(report)).not.toContain(SECRET)
    const logged = lines.join("\n")
    expect(logged).not.toContain(SECRET)
    expect(logged).not.toContain("sk-live-abcdef")
    expect(logged).not.toContain("ya29.token")
    expect(logged).not.toContain("ghp_abc")
    expect(logged).not.toContain(jwt)
    expect(logged).toContain("[REDACTED]")
  })

  it("does not start a second read while one is in flight", async () => {
    let calls = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const source: QuotaSource = {
      id: "local_credentials",
      async read() {
        calls += 1
        await gate
        return []
      },
    }
    const poller = new QuotaPoller(source)
    const first = poller.refresh()
    const second = poller.refresh()
    release?.()
    await first
    await second
    expect(calls).toBe(1)
  })
})

describe("quota on the daemon", () => {
  const daemons: Daemon[] = []

  afterEach(async () => {
    for (const daemon of daemons.splice(0)) await daemon.stop()
    cleanupTempDirs()
  })

  it("keeps running when a read throws and does not put the secret on the device report", async () => {
    const lines: string[] = []
    const log = pino(
      { level: "info" },
      {
        write(chunk: string) {
          lines.push(String(chunk))
        },
      }
    )
    let reads = 0
    const source: QuotaSource = {
      id: "local_credentials",
      read() {
        reads += 1
        return Promise.reject(new Error(`Bearer ${SECRET}`))
      },
    }
    const dataDir = tempDir()
    const server = new MemoryServer("device-1")
    const daemon = await new Daemon({
      dataDir,
      flavor: "dev",
      agentSandbox: null,
      link: server.link(),
      credential: "cred-1",
      harnesses: [],
      log,
      quotaSource: source,
    }).start()
    daemons.push(daemon)
    await daemon.syncWithServer()
    expect(reads).toBe(0)
    expect(lines.join("\n")).not.toContain("quota refresh failed")
    expect(lines.join("\n")).not.toContain(SECRET)
    const sent = server.devices.get("device-1")?.reports.at(-1)
    expect(JSON.stringify(server.devices.get("device-1")?.reports)).not.toContain(SECRET)
    const quotas = sent?.quotas ?? []
    expect(quotas).toHaveLength(3)
    expect(
      quotas.every((quota: QuotaSnapshot) => quota.status === "unknown")
    ).toBe(true)

    const client = await connectDaemonInDataDir(dataDir, CLIENT)
    const report = await client.request("quota.snapshot")
    expect(reads).toBe(1)
    expect(lines.join("\n")).toContain("quota refresh failed")
    expect(lines.join("\n")).toContain("[REDACTED]")
    expect(report.quotas.every((quota) => quota.status === "unknown")).toBe(
      true
    )
    expect(JSON.stringify(report)).not.toContain(SECRET)
    const status = await client.request("daemon.status")
    expect(status.pid).toBe(process.pid)
    expect(JSON.stringify(status.quotas)).not.toContain(SECRET)
    client.close()
  })
})

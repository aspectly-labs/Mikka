// Messages and stops from people reach running agents (ADR 0018): on each
// gateway push the daemon reads the server's commands once, hands messages to
// the session, acks them, and cancels runs a person stopped.
import { afterEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as service from '../src/service'

import type { RunChunk } from "../src/chunks"
import { Daemon } from "../src/main"
import { MemoryServer } from "./memory-server"
import { SessionRejectedError } from '../src/server-link-http'
import { cleanupTempDirs, makeRepo, tempDir, waitFor } from "./helpers"

const DEVICE = "device-1"
const daemons: Daemon[] = []

async function setup(
  configure?: (link: ReturnType<MemoryServer["link"]>) => void,
  rejection?: { value: boolean },
) {
  const repo = await makeRepo()
  const server = new MemoryServer(DEVICE)
  const link = server.link()
  server.addRepo(DEVICE, { repoId: "repo-1", name: "sandbox", path: repo })
  configure?.(link)
  const daemon = await new Daemon({
    dataDir: tempDir(),
    flavor: "dev",
    agentSandbox: null,
    link: { ...link, fetchCommands: (...args) => rejection?.value ? Promise.reject(new SessionRejectedError()) : link.fetchCommands(...args) },
    credential: "cred-1",
    harnesses: [{ harness: "mock", installed: true, version: "test" }],
    mockSpeed: 2,
  }).start()
  daemons.push(daemon)
  await daemon.syncWithServer()
  return { server, daemon }
}

function queueLongRun(server: MemoryServer) {
  return server.queueRun(DEVICE, {
    issueId: "issue-long",
    repoId: "repo-1",
    baseBranch: "main",
    harness: "mock",
    prompt: "do it",
    fixture: "long-running",
  })
}

function text(chunks: RunChunk[]) {
  return chunks
    .flatMap((c) => (c.type === "text-delta" ? [c.delta] : []))
    .join("")
}

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
  vi.restoreAllMocks()
  cleanupTempDirs()
})

it('uninstall waits for active threads, persists and sends its receipt, removes the service and credentials, then exits', async () => {
  const commandId = '10000000-0000-4000-8000-000000000002'
  const home = tempDir(), unit = join(home, '.config/systemd/user/mikka-daemon.service')
  mkdirSync(join(home, '.config/systemd/user'), { recursive: true })
  writeFileSync(unit, 'fixture service')
  const events: string[] = []
  let removing = false, current: Daemon | undefined
  const uninstall = service.uninstallService
  vi.spyOn(service, 'uninstallService').mockImplementation(clear => uninstall(() => {
    clear(); events.push('credential')
  }, { manager: 'systemd', home, uid: 1000,
    run: async (program, args) => { events.push(`${program} ${args.join(' ')}`) },
    exit: () => { events.push('exit') },
  }))
  const { server, daemon } = await setup(link => {
    const report = link.report.bind(link)
    link.report = async (id, sent) => {
      const result = await report(id, sent)
      if (sent.completedDeviceCommands?.includes(commandId)) {
        expect(JSON.parse(readFileSync(current!.paths.device, 'utf8')).completedDeviceCommands).toContain(commandId)
        events.push('ack')
      }
      return result
    }
    // A person asked to remove the device: the next commands read names the uninstall.
    const read = link.fetchCommands.bind(link)
    link.fetchCommands = async (...args) => {
      const response = await read(...args)
      return removing ? { ...response, deviceCommands: [{ id: commandId, kind: 'uninstall' }] } : response
    }
  })
  current = daemon
  const runId = queueLongRun(server)
  await daemon.syncWithServer()
  await waitFor(() => daemon.supervisor.get(runId).state === 'running')
  removing = true
  await daemon.syncWithServer()
  expect(daemon.status().draining).toBe(true)
  expect(events).toEqual([])
  expect(daemon.supervisor.get(runId).state).toBe('running')
  mkdirSync(daemon.paths.repos, { recursive: true }); mkdirSync(daemon.paths.worktrees, { recursive: true })
  for (const directory of [daemon.paths.repos, daemon.paths.worktrees]) writeFileSync(join(directory, 'keep'), 'retained')
  server.requestStop(runId)
  await waitFor(() => events.includes('exit'))
  expect(events).toEqual(['ack', 'systemctl --user disable mikka-daemon.service', 'systemctl --user daemon-reload', 'credential', 'exit'])
  expect(existsSync(unit)).toBe(false)
  expect(JSON.parse(readFileSync(daemon.paths.device, 'utf8')).credential).toBeUndefined()
  expect(existsSync(daemon.paths.secret)).toBe(false)
  for (const directory of [daemon.paths.repos, daemon.paths.worktrees]) expect(readFileSync(join(directory, 'keep'), 'utf8')).toBe('retained')
})

it("redetect refreshes harnesses through the shared device command channel", async()=>{
  const commandId="10000000-0000-4000-8000-000000000001"
  let pending=true
  const reports: {completedDeviceCommands?:string[];harnesses:{version:string|null}[]}[]=[]
  await setup(link=>{
    const report=link.report.bind(link)
    link.report=async(deviceId,sent)=>{
      reports.push(sent as typeof reports[number])
      const result=await report(deviceId,sent)
      if(pending){pending=false;return {...result,deviceCommands:[{id:commandId,kind:'redetect'}]}}
      return result
    }
  })
  await waitFor(()=>reports.some(report=>report.completedDeviceCommands?.includes(commandId)))
  const refreshed=reports.find(report=>report.completedDeviceCommands?.includes(commandId))!
  expect(refreshed.harnesses.every(info=>info.version!=='test')).toBe(true)
})

describe("run commands", () => {
  it('cancels active work when the application rejects the device credential', async () => {
    const rejected = { value: false }
    const { server, daemon } = await setup(undefined, rejected)
    const runId = queueLongRun(server)
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.get(runId).state === 'running')
    rejected.value = true
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.get(runId).state === 'cancelled')
    expect(daemon.status().signedIn).toBe(false)
    expect(daemon.status().server).toBe('unregistered')
  })
  it("hands a person's message to the running agent and acks it once", async () => {
    const { server, daemon } = await setup()
    const runId = queueLongRun(server)
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.get(runId).state === "running")

    const messageId = server.sendInput(runId, "use pnpm")
    await waitFor(() => server.inputs.get(messageId)?.deliveredAt)
    await waitFor(() =>
      text(server.chunksFor(runId)).includes("Noted: use pnpm")
    )

    // Acked: the next read no longer hands it out.
    const { commands } = await server.link().fetchCommands(DEVICE)
    expect(commands).toEqual([])
  })

  it("cancels the run when a person stops it, and closes its message", async () => {
    const { server, daemon } = await setup()
    const runId = queueLongRun(server)
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.get(runId).state === "running")
    await waitFor(() => text(server.chunksFor(runId)).includes("step 1."))

    server.requestStop(runId)
    await daemon.supervisor.idle()
    await waitFor(() => daemon.status().pendingUploads === 0)
    expect(daemon.supervisor.get(runId)).toMatchObject({
      state: "cancelled",
      stopReason: "cancelled",
    })
    expect(server.runs.get(runId)?.completion?.stopReason).toBe("cancelled")

    // Every message that started also finished; run state is never stored.
    const chunks = server.chunksFor(runId)
    const stored = chunks.filter(
      (c) => !(c.type === "data-run-state" && c.transient)
    )
    expect(chunks.filter((c) => c.type === "data-run-state").length).toBe(
      chunks.length - stored.length
    )
    expect(stored.filter((c) => c.type === "start").length).toBe(
      stored.filter((c) => c.type === "finish").length
    )
    expect(stored.at(-1)?.type).toBe("finish")
  })

  it("keeps taking messages for other runs while one is being stopped", async () => {
    const { server, daemon } = await setup()
    const stopped = queueLongRun(server)
    const other = server.queueRun(DEVICE, {
      issueId: "issue-other",
      repoId: "repo-1",
      baseBranch: "main",
      harness: "mock",
      prompt: "do it",
      fixture: "long-running",
    })
    await daemon.syncWithServer()
    await waitFor(
      () =>
        daemon.supervisor.get(stopped).state === "running" &&
        daemon.supervisor.get(other).state === "running"
    )

    server.requestStop(stopped)
    await waitFor(() => daemon.supervisor.get(stopped).state === "cancelled")
    const sentAt = Date.now()
    const messageId = server.sendInput(other, "use pnpm")
    await waitFor(() => server.inputs.get(messageId)?.deliveredAt)
    // The stop still pending on the server must not hold up the next read.
    expect(server.inputs.get(messageId)!.deliveredAt! - sentAt).toBeLessThan(
      500
    )
  })

  it("runs overlapping server passes one after another, so it registers once", async () => {
    const server = new MemoryServer()
    const link = server.link()
    let registrations = 0
    const daemon = await new Daemon({
      dataDir: tempDir(),
      flavor: "dev",
      agentSandbox: null,
      link: {
        ...link,
        registerDevice: (...args) => {
          registrations++
          return link.registerDevice(...args)
        },
      },
      credential: "cred-1",
      harnesses: [{ harness: "mock", installed: true, version: "test" }],
    }).start()
    daemons.push(daemon)
    await Promise.all([daemon.syncWithServer(), daemon.syncWithServer()])
    expect(registrations).toBe(1)
  })

  it("ignores commands for runs it does not have, and keeps reading after a network cut", async () => {
    const { server, daemon } = await setup()
    server.online = false
    await new Promise((resolve) => setTimeout(resolve, 300))
    server.online = true
    const runId = queueLongRun(server)
    await daemon.syncWithServer()
    await waitFor(() => daemon.supervisor.get(runId).state === "running")
    server.sendInput("someone-elses-run", "hello")
    const messageId = server.sendInput(runId, "still there?")
    await waitFor(() => server.inputs.get(messageId)?.deliveredAt, 20_000)
  })
})

import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

import {
  isTerminalRunState, runEventBatchSchema, SESSION_LEASE_MS, type DeviceForemanCommand, type DeviceReport,
  type RunCheckpoint, type RunCompletion, type RunState,
} from '@mikka/protocol'

import type { RunChunk } from '../src/chunks'
import { DaemonError, RunNotPinnedHereError, ServerUnreachableError } from '../src/errors'
import type { DeviceInfo, DeviceRepo, RunAssignment, RunCommand, RunPatch, ServerLink } from '../src/server-link'
import { TestSocket } from './gateway-socket'

interface RecordedRun {
  assignment: Omit<RunAssignment, 'deviceId'>
  deviceId: string
  state: RunState
  patches: RunPatch[]
  completion?: RunCompletion
  checkpoint?: RunCheckpoint
}

/** One test device. Record the daemon's reports, patches and receipts for assertions. */
export class MemoryServer {
  online = true
  foreman?: DeviceForemanCommand | null
  registration?: { credential: string; info: DeviceInfo }
  readonly reports: DeviceReport[] = []
  readonly repos = new Map<string, DeviceRepo[]>()
  readonly runs = new Map<string, RecordedRun>()
  readonly streams = new Map<string, RunChunk[]>()
  readonly inputs = new Map<string, { runId: string; text: string; deliveredAt?: number }>()
  private readonly stops = new Set<string>()
  private socket?: TestSocket

  constructor(readonly deviceId: string = randomUUID()) {}

  addRepo(deviceId: string, repo: DeviceRepo) {
    this.repos.set(deviceId, [...this.repos.get(deviceId) ?? [], repo])
  }

  queueRun(deviceId: string, run: Omit<RunAssignment, 'deviceId' | 'runId'> & { runId?: string }) {
    const runId = run.runId ?? randomUUID()
    const path = run.issueId !== null && this.repos.get(deviceId)?.find(repo => repo.repoId === run.repoId)?.path
    this.runs.set(runId, {
      assignment: { ...run, runId, remoteUrl: run.remoteUrl ?? (path ? pathToFileURL(path).href : undefined) },
      deviceId, state: 'queued', patches: [],
    })
    this.pushWork(deviceId)
    return runId
  }

  sendInput(runId: string, text: string) {
    const messageId = randomUUID()
    this.inputs.set(messageId, { runId, text })
    this.pushWork(this.deviceId)
    return messageId
  }

  requestStop(runId: string) {
    this.stops.add(runId)
    this.pushWork(this.deviceId)
  }

  pushWork(deviceId: string) {
    if (deviceId === this.deviceId && this.socket?.readyState === 1) this.socket.emit('message', { data: 'work' })
  }

  closeSessions() { this.socket?.close() }

  chunksFor(runId: string) { return this.streams.get(runId) ?? [] }

  private check() {
    if (!this.online) throw new ServerUnreachableError()
  }

  link(): ServerLink {
    return {
      registerDevice: async (credential, info) => {
        this.check()
        this.registration = { credential, info }
        return { deviceId: this.deviceId }
      },
      report: async (_, report) => { this.check(); this.reports.push(report); return {} },
      deviceGateway: async () => {
        this.check()
        return { url: 'wss://fixture.invalid', protocol: `mikka-ticket-1-${'0'.repeat(64)}` }
      },
      openDeviceGateway: () => {
        const socket = this.socket = new TestSocket()
        setTimeout(() => { if (socket.readyState === 0) socket.emit(this.online ? 'open' : 'error') }, 0)
        return socket
      },
      listRepos: async id => { this.check(); return this.repos.get(id) ?? [] },
      pendingRuns: async (deviceId, skip = []) => {
        this.check()
        return [...this.runs].flatMap(([id, run]) =>
          run.deviceId === deviceId && run.state === 'queued' && !skip.includes(id) ? [id] : [])
      },
      claimRun: async (deviceId, runId) => {
        this.check()
        const run = this.runs.get(runId)
        if (run?.deviceId !== deviceId) throw new RunNotPinnedHereError(runId)
        if (run.state === 'queued') run.state = 'preparing'
        return { ...run.assignment, deviceId, leaseExpiresAt: new Date(Date.now() + SESSION_LEASE_MS).toISOString() }
      },
      appendRunChunks: async (runId, batch) => {
        this.check()
        if (!runEventBatchSchema.safeParse(batch).success) throw new DaemonError(400, 'Invalid event batch')
        const stream = this.chunksFor(runId)
        stream.push(...batch.chunks.slice(Math.max(0, stream.length + 1 - batch.fromSeq)))
        this.streams.set(runId, stream)
        return { offset: String(stream.length) }
      },
      updateRun: async (runId, patch) => {
        this.check()
        const run = this.runs.get(runId)
        if (!run) return
        if (patch.observedModel === undefined) run.state = patch.state
        run.patches.push(patch)
      },
      checkpointRun: async (runId, checkpoint) => {
        this.check()
        const run = this.runs.get(runId)
        if (!run || isTerminalRunState(run.state)) return
        const takenAt = new Date().toISOString()
        run.checkpoint = { ...checkpoint, takenAt }
        return { runId, takenAt }
      },
      completeRun: async (runId, completion) => {
        this.check()
        const run = this.runs.get(runId)
        if (run) run.completion ??= completion
      },
      fetchCommands: async (deviceId, { skipRuns = [] } = {}) => {
        this.check()
        const active = (id: string) => {
          const run = this.runs.get(id)
          return run?.deviceId === deviceId && run.state !== 'queued' && !isTerminalRunState(run.state) && !skipRuns.includes(id)
        }
        const commands: RunCommand[] = [...this.stops].filter(active).map(runId => ({ kind: 'stop', runId }))
        for (const [messageId, { runId, text, deliveredAt }] of this.inputs) {
          if (!deliveredAt && active(runId) && !this.stops.has(runId)) commands.push({ kind: 'input', runId, messageId, text })
        }
        return { commands, foreman: this.foreman }
      },
      ackCommands: async (_, delivered) => {
        this.check()
        for (const id of delivered) {
          const input = this.inputs.get(id)
          if (input) input.deliveredAt ??= Date.now()
        }
      },
    }
  }
}

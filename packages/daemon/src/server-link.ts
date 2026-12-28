// The daemon's only view of the server. Everything the daemon needs from the
// cloud goes through `ServerLink`, implemented by `HttpServerLink`.
// Every payload shape is owned by packages/protocol (`./device`,
// `./run`); nothing is declared here (ADR 0016).
//
// Run output is appended per run with the daemon's producer sequence
// (`fromSeq`), so a batch re-sent after a lost response is applied once.
//
// The daemon never writes issue state. It reports how each run ended
// (`completeRun`: stop reason + handoff report) and the server decides the
// issue's next step.
import type { SkillReceiptRevalidation } from '@mikka/protocol/skill'

import {
  type DeviceGatewayTicket,
  type DeviceRegistration,
  type DeviceReport,
  type DeviceReportResult,
  type DeviceRepo,
  type RunAssignment,
  type RunCompletion,
  type RunCommand,
  type RunPatch,
  type RunCheckpoint,
  type RunCheckpointReceipt,
  type DaemonVersions,
  type DeviceManagementCommand,
  type DeviceRegistered,
} from "@mikka/protocol"

import type { CaptureUploadRequest, CaptureUploadResponse, CaptureView, ScreenCaptureRequest, ScreenCaptureResponse } from "@mikka/protocol/capture"
import type { RunChunk } from "./chunks"
import type { ToolApprovalGate } from "./agents/tool-approval"
import type { RunMailbox } from './run-mailbox'
import type { RunDrive } from './run-drive'
import type { WorkspaceReadCommand, WorkspaceReadReceipt } from '@mikka/protocol/coding-workspace'
import type { DownloadedChatFile } from './agents/chat-files'
import type { NativeBrokerContext } from '@mikka/protocol/subscription'
import type { DeviceGatewaySocket } from "./device-gateway"

export type {
  DeviceRepo,
  RunAssignment,
  RunCommand,
  RunPatch,
  SetupRecipe,
} from "@mikka/protocol"
export { DEVICE_SESSION_LOCAL_GRACE_MS } from "@mikka/protocol"

/** What the daemon sends when it registers (`deviceId` re-registers). */
export type DeviceInfo = Omit<DeviceRegistration, "deviceId">

export interface ChunkBatch {
  /** Producer sequence of the first chunk (1-based, per run). */
  fromSeq: number
  chunks: RunChunk[]
}

/**
 * Calls throw `ServerUnreachableError` when the server cannot be reached;
 * the daemon keeps running and retries (offline tolerance, R13).
 */
export interface ServerLink {
  downloadChatFile?(assignment: RunAssignment, id: string, signal: AbortSignal): Promise<DownloadedChatFile>
  /** Authenticated policy validation before repository/setup effects, including resume. */
  verifyRunPolicy?(assignment: RunAssignment, signal: AbortSignal): Promise<unknown>
  prepareRunToolApproval?(assignment: RunAssignment, signal: AbortSignal, check: () => void, worktree?: string): Promise<ToolApprovalGate>
  /**
   * Called when any route answers 426 `daemonUpgradeRequired`, wherever the
   * request came from, so the daemon stops before its next request.
   */
  onUpgradeRequired?(listener: (latest?: string) => void): void
  /** Optional host-only adapter for the claimed run; never model-supplied. */
  prepareRunMailbox?(assignment: RunAssignment, signal: AbortSignal, check: () => void): Promise<RunMailbox | undefined>
  /** The run's shared Drive mirror over its MCP endpoint (decision 2026-11-19-2200). */
  prepareRunDrive?(assignment: RunAssignment, signal: AbortSignal): Promise<RunDrive | undefined>

  /**
   * `credential` is the session from `mikka daemon login` (Better Auth
   * device authorization, RFC 8628) or one the signed-in desktop handed
   * over. `knownDeviceId` re-registers a device this daemon registered
   * before.
   */
  registerDevice(
    credential: string,
    info: DeviceInfo,
    knownDeviceId?: string
  ): Promise<{ deviceId: string; tracing?: DeviceRegistered["tracing"] }>
  /**
   * What changed on the device, sent once when it changes and once after each
   * socket open (decision 2026-11-17-2215). It renews nothing.
   */
  report(deviceId: string, report: DeviceReport): Promise<DeviceReportResult>
  listRepos(deviceId: string): Promise<DeviceRepo[]>
  /** Ids of queued runs pinned to this device. */
  pendingRuns(deviceId: string, skip?: readonly string[]): Promise<string[]>
  /** Fails with `RunNotPinnedHereError` for runs pinned elsewhere. */
  claimRun(deviceId: string, runId: string, signal?: AbortSignal, options?: { initialRepository: true }): Promise<RunAssignment>
  localComputerAuthority?(deviceId: string, runId: string): Promise<NonNullable<RunAssignment['localComputer']>>
  /** Receipted resumes require a current online source/access/lease fence. */
  validateSkillReceipt?(runId:string,receiptId:string):Promise<SkillReceiptRevalidation>
  /** Private hosted-run channel; these methods never return provider tokens. */
  nativeContext?(deviceId:string,runId:string,signal?:AbortSignal,requireModelCatalogue?:boolean):Promise<NativeBrokerContext>
  /** Natural-expiry renewal only; initial GitHub credentials arrive with the claim. */
  githubLease?(deviceId:string,runId:string,signal?:AbortSignal,startupRepository?:string):Promise<{ token: string; expiresAt: string | null }>
  /**
   * Screenshots and recordings a run keeps as evidence (`@mikka/protocol/capture`).
   * Optional: links without them keep the files on this machine.
   */
  beginCapture?(runId: string, request: CaptureUploadRequest, signal?: AbortSignal): Promise<CaptureUploadResponse>
  resumeCapture?(runId: string, captureId: string, signal?: AbortSignal): Promise<CaptureUploadResponse>
  sendCapture?(runId: string, captureId: string, upload: CaptureUploadResponse["upload"], bytes: Uint8Array, contentType: string, signal?: AbortSignal): Promise<void>
  completeCapture?(runId: string, captureId: string, signal?: AbortSignal): Promise<CaptureView>
  /** The cloud computer's capture tools for a run on this cloud worker. */
  screenCapture?(runId: string, request: ScreenCaptureRequest, signal?: AbortSignal): Promise<ScreenCaptureResponse>
  /** Appends to the run's event stream; returns the new tail offset. */
  appendRunChunks(runId: string, batch: ChunkBatch): Promise<{ offset: string }>
  updateRun(runId: string, patch: RunPatch): Promise<void>
  /** Reports how the run ended, once, after its terminal `updateRun`. */
  completeRun(runId: string, completion: RunCompletion): Promise<void>
  /**
   * Saves the run's work in progress; the server keeps the latest one so
   * another machine can take the run over. Optional: links without it
   * keep work on this machine only.
   */
  checkpointRun?(runId: string, checkpoint: RunCheckpoint): Promise<RunCheckpointReceipt | void>
  /**
   * Messages people sent this device's runs and stops they asked for
   * (ADR 0018), runs queued for it (`onQueuedRuns`) and device commands.
   * The daemon reads once per gateway push or socket open, with
   * `waitSeconds` 0; it never long-polls (decision 2026-11-17-2215).
   */
  fetchCommands(
    deviceId: string,
    waitSeconds: number,
    options?: FetchCommandsOptions
  ): Promise<RunCommand[]>
  answerWorkspaceRead?(deviceId: string, requestId: string, receipt: WorkspaceReadReceipt, options: { expiresAt: string; signal?: AbortSignal }): Promise<void>
  /**
   * A short-lived ticket for the device session socket. A server without a
   * gateway refuses with `DeviceGatewayRequiredError`; it has no devices.
   */
  deviceGateway(
    deviceId: string,
    signal?: AbortSignal
  ): Promise<DeviceGatewayTicket>
  /** Opens the session socket for a ticket; the daemon uses the global WebSocket without it. */
  openDeviceGateway?(url: string, protocol: string): DeviceGatewaySocket
  /** Marks messages as handed to their agents. */
  ackCommands(deviceId: string, delivered: string[], refusedSteers?: string[]): Promise<void>
}

export interface FetchCommandsOptions {
  onMcpChecks?: (commands: import('@mikka/protocol/mcp-check').McpDeviceCheckCommand[]) => void
  signal?: AbortSignal
  workspaceSkip?: readonly string[]
  onWorkspaceRequests?: (requests: WorkspaceReadCommand[]) => void
  skipRuns?: readonly string[]
  onQueuedRuns?: (runIds: string[]) => void
  /**
   * The newest release this daemon knows of. Sending it asks the server for
   * releases and the oldest pending device command on this read.
   */
  updates?: { daemonLatest: string; skipDeviceCommands?: readonly string[] }
  onUpdates?: (updates: { daemonVersions?: DaemonVersions; deviceCommands: DeviceManagementCommand[] }) => void
}

import type { WorkspaceReadReceipt } from '@mikka/protocol/coding-workspace'
// HTTP transport for `ServerLink`: the routes apps/server serves for the
// daemon (ADR 0016). Paths and payloads come from packages/protocol
// (`devicePaths`, `runCompletePath` and their zod schemas); responses are
// decoded with those schemas, so a server that drifts from the contract
// fails loudly instead of corrupting the journal.
//
// Credentials: every route, the device's and its runs' (events, patch,
// complete), uses the daemon's device session (Bearer). Agents hold no server
// credential; they hand in to the daemon, which reports for them.
//
// Every request carries DEVICE_SESSION_HEADER (decision 2026-11-17-2215).
//
// Status handling: network errors, 5xx and 429 mean "try again later"
// (`ServerUnreachableError`, the outbox keeps the item); 426 from any route is
// `DaemonUpgradeRequiredError` and tells `onUpgradeRequired` listeners; 409 on
// a claim is `DeviceSessionRequiredError` (redial first) or
// `RunNotPinnedHereError`; 503 `deviceGatewayRequired` on the ticket is
// `DeviceGatewayRequiredError`; any other 4xx is a refusal (`DaemonError`)
// that retrying cannot fix.
import { z } from "zod"
import { CHAT_FILE_BUFFERED_MAX_BYTES, chatFileTransferSchema } from '@mikka/protocol/chat-attachments'
import { deviceRequestHeaders, deviceSessionHeaders } from "./device-request-headers"
import { ToolApprovalGate } from "./agents/tool-approval"
import { POLICY_SNAPSHOT_REFRESH_MS, policyDistributionContextSchema, policyIssuer, signedPolicySnapshotSchema } from '@mikka/protocol/policy-snapshot'
import { verifyPolicySnapshot } from '@mikka/protocol/node-policy-snapshot'
import { skillReceiptRevalidationSchema } from '@mikka/protocol/skill'
import { nativeBrokerContextSchema } from '@mikka/protocol/subscription'
import { captureCompleteResponse, capturePaths, captureUploadResponse, screenCaptureResponse, type CaptureUploadRequest, type CaptureUploadResponse, type ScreenCaptureRequest } from '@mikka/protocol/capture'

import {
  CLIENT_VERSION_HEADER,
  hostedApiUpgrade,
  RUN_CHECKPOINT_MAX_BODY_BYTES,
  DAEMON_RPC_ERRORS,
  COMMANDS_SKIP_PARAM,
  devicePaths,
  deviceRegistered,
  deviceForemanRequest,
  deviceForemanResponses,
  type DeviceForemanRequest,
  type DeviceForemanResponse,
  deviceReposResponse,
  deviceGatewaySchema,
  deviceReportResultSchema,
  pendingRunsResponse,
  runAssignmentSchema,
  deviceClaimSchema,
  runCheckpointReceiptFor,
  runGitHubCredentialSchema,
  runCommandsResponse,
  daemonVersionsSchema,
  runCompletePath,
  runCompletion,
  RUN_LEASE_MS,
  runEventsAccepted,
  type DeviceReport,
  type DeviceReportResult,
  type RunCommandsAck,
  type RunCheckpoint,
  type RunCompletion,
  type RunPatch,
} from "@mikka/protocol"

import {
  DaemonError,
  DaemonUpgradeRequiredError,
  DeviceGatewayRequiredError,
  DeviceSessionRequiredError,
  InvalidIdError,
  RunNotPinnedHereError,
  ServerUnreachableError,
} from "./errors"
import { DAEMON_VERSION } from "./paths"
import { canonicalDeviceServer, CLOUD_SERVER, trimTrailingSlashes } from './device-server'
import { createRunMailbox } from './run-mailbox'
import { createRunDrive } from './run-drive'
import { homedir } from 'node:os'
import { join as joinPath } from 'node:path'
import { daemonTracer, routeTemplate } from "./tracing"
import { runRuntimeTimings } from "./run-runtime-timing"
import type {
  ChunkBatch,
  DeviceInfo,
  FetchCommandsOptions,
  RunAssignment,
  ServerLink,
} from "./server-link"

export { deviceSessionHeaders } from "./device-request-headers"

const deviceSessionRejection = z.object({ error: z.enum(["Unauthorized", "authRequired"]) }).strict()
/** A refusal's machine-readable reason, under `code` or `error`. */
const refusalCode = (body: unknown) => {
  if (typeof body !== "object" || body === null) return undefined
  const { code, error } = body as { code?: unknown; error?: unknown }
  return typeof code === "string" ? code : typeof error === "string" ? error : undefined
}

/**
 * Ids go into the path as one escaped segment each. `.` and `..` survive
 * escaping (and URL parsing treats `%2E%2E` as `..` too), so they are refused.
 */
export function checkId(id: string): string {
  if (id === "" || id === "." || id === "..") {
    throw new InvalidIdError(`Refusing id ${JSON.stringify(id)} in a URL path`)
  }
  return id
}

/** One escaped path segment (the protocol's path builders escape too). */
export function seg(id: string): string {
  return encodeURIComponent(checkId(id))
}

/** The server refused the daemon's session: sign in again. */
export class SessionRejectedError extends DaemonError {
  constructor() {
    super(
      DAEMON_RPC_ERRORS.unauthorized,
      "The server refused this device's session; run `mikka daemon login` again."
    )
  }
}

interface CallOptions<T> {
  initialRepository?: true
  body?: unknown
  schema?: z.ZodType<T>
  /** Endpoint-specific success decoding, including an older empty response. */
  decodeResponse?: (response: Response) => Promise<unknown>
  /** Map 409 to `DeviceSessionRequiredError` or `RunNotPinnedHereError` for this run. */
  claimOf?: string
  /** Map 503 `deviceGatewayRequired` to `DeviceGatewayRequiredError`. */
  gatewayRequired?: true
  /** Default 15 s. */
  timeoutMs?: number
  signal?: AbortSignal
}

// The server may live under a path (https://mikka.example.com/mikka), which
// new URL("/v1/...", base) would drop, so paths are appended to the base.
export function serverUrl(base: string, path: string): URL {
  return new URL(`${base.replace(/\/+$/, "")}${path}`)
}

export class HttpServerLink implements ServerLink {
  private readonly upgradeListeners = new Set<(latest?: string) => void>()

  onUpgradeRequired(listener: (latest?: string) => void) {
    this.upgradeListeners.add(listener)
  }
  /** A custom server owns its storage. Never follow an off-server transfer
   * capability, even when an older server ignores the requested transport. */
  private captureTransferPath(path: string) {
    return this.serverUrl === CLOUD_SERVER ? path : path + '?transfer=buffered'
  }

  async downloadChatFile(assignment: RunAssignment, id: string, signal: AbortSignal) {
    const mode = this.serverUrl === CLOUD_SERVER ? 'stream' : 'buffered'
    const path = `/v1/devices/${seg(assignment.deviceId)}/runs/${seg(assignment.runId)}/attachments/${seg(id)}?transfer=${mode}&expired=metadata`
    const transfer = await this.call('GET', path, { schema: chatFileTransferSchema, signal, timeoutMs: 60000 })
    if ('data' in transfer || 'expired' in transfer) return transfer
    if (mode === 'buffered') throw Error('Attachment must be relayed by the selected server')
    const url = new URL(transfer.downloadUrl)
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.r2.cloudflarestorage.com') || url.username || url.password || url.port) throw Error('Invalid attachment storage origin')
    // The capability is sufficient: never forward the device session to storage.
    const deadline = Math.ceil(transfer.size / CHAT_FILE_BUFFERED_MAX_BYTES) * 60_000
    const response = await this.taskFetch(assignment.runId, 'storage_transfer', url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(deadline)]) })
    if (!response.ok || !response.body) throw Error('Attachment storage unavailable')
    if (transfer.storageEtag && response.headers.get('etag') !== transfer.storageEtag) {
      await response.body.cancel()
      throw Error('Attachment content mismatch')
    }
    const { downloadUrl: _downloadUrl, ...metadata } = transfer
    return { ...metadata, stream: response.body }
  }
  /** Run entry and resume both call this before repository/setup execution. */
  async verifyRunPolicy(assignment: RunAssignment, signal: AbortSignal) {
    if (signal.aborted) throw Error('Run policy cancelled')
    const path = `/v1/runs/${seg(assignment.runId)}/policy-snapshot`
    const response = await this.send('GET',`${path}?deviceId=${seg(assignment.deviceId)}`,undefined,this.credential,{signal,timeoutMs:5000})
    // Compatibility for an older, unmanaged server only. A signed/required
    // cached assignment cannot invent its own trust key or silently downgrade.
    if (response.status === 404 && !assignment.policySnapshot && !assignment.policySnapshotRequired) return null
    if (!response.ok) throw Error('Run policy distribution unavailable')
    const context = policyDistributionContextSchema.parse(await response.json())
    if (context.issuer !== policyIssuer(this.baseUrl) || context.deviceId !== assignment.deviceId || context.runId !== assignment.runId || context.revision !== assignment.policyRevision) throw Error('Run policy context changed')
    if (!assignment.policySnapshot) {
      if (context.required || assignment.policySnapshotRequired) throw Error('Signed run policy required')
      return context
    }
    if (!assignment.policy || !assignment.policyRevision) throw Error('Run policy unavailable')
    const expected = {runId:assignment.runId,deviceId:assignment.deviceId,revision:assignment.policyRevision,policy:assignment.policy}
    let snapshot = verifyPolicySnapshot(assignment.policySnapshot,context,expected,{allowExpired:true})
    if (snapshot.payload.expiresAt - Date.now() <= POLICY_SNAPSHOT_REFRESH_MS) {
      const renewed = await this.call('POST',path,{body:{deviceId:assignment.deviceId,snapshot},schema:signedPolicySnapshotSchema,signal,timeoutMs:5000})
      snapshot = verifyPolicySnapshot(renewed,context,expected)
    } else snapshot = verifyPolicySnapshot(snapshot,context,expected)
    assignment.policySnapshot = snapshot
    assignment.policy = snapshot.payload.policy
    Object.freeze(assignment.policy.permissions); Object.freeze(assignment.policy.networkAllow)
    if (assignment.policy.networkCeiling) Object.freeze(assignment.policy.networkCeiling)
    Object.freeze(assignment.policy)
    return context
  }

  async prepareRunToolApproval(assignment: RunAssignment, signal: AbortSignal, check: () => void) {
    if (!assignment.policy || !assignment.policyRevision) throw new Error('Run policy unavailable')
    // The claim and entry policy verification already bind this task to its
    // owner and device. Operation-time checks use the held local lease only.
    // Server revocations are pushed through the device session; the stop
    // command they deliver revokes this gate and terminates the CLI group.
    const gate = new ToolApprovalGate(assignment.runId, {
      isLive: () => {
        if (signal.aborted) return false
        try { check(); return true } catch { return false }
      },
    })
    const abort = () => gate.revoke()
    gate.onRevoke(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) gate.revoke()
    else signal.addEventListener('abort', abort, { once: true })
    return gate
  }
  async prepareRunMailbox(assignment: RunAssignment, signal: AbortSignal, check: () => void) {
    return createRunMailbox({ assignment, signal, check, endpoint: serverUrl(this.baseUrl, '/api/mcp'), fetch: (url, init) => this.taskFetch(assignment.runId, 'mailbox_operation', url, init),
      headers: { [CLIENT_VERSION_HEADER]: this.clientVersion, ...deviceSessionHeaders, ...(this.protectionBypass ? { 'x-vercel-protection-bypass': this.protectionBypass } : {}) } })
  }
  async prepareRunDrive(assignment: RunAssignment, signal: AbortSignal) {
    return createRunDrive({ assignment, signal, endpoint: serverUrl(this.baseUrl, '/api/mcp'), root: joinPath(process.env.HOME || homedir(), '.mikka', 'drive'),
      fetch: (url, init) => this.taskFetch(assignment.runId, 'task_data', url, init),
      headers: { [CLIENT_VERSION_HEADER]: this.clientVersion, ...deviceSessionHeaders, ...(this.protectionBypass ? { 'x-vercel-protection-bypass': this.protectionBypass } : {}) } })
  }

  /** Device session, set by `registerDevice`. */
  private credential: string | null = null
  private registeredDevice?: string
  private session = new AbortController()

  get serverUrl() { return trimTrailingSlashes(new URL(this.baseUrl).href) }

  clearCredential() {
    this.credential = null
    this.registeredDevice = undefined
    this.session.abort()
  }

  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clientVersion: string = DAEMON_VERSION,
    private readonly protectionBypass?: string
  ) {
    if (protectionBypass) {
      const url = new URL(baseUrl)
      if (url.protocol !== 'https:' || !url.hostname.endsWith('.vercel.app') || url.username || url.password || url.search || url.hash || !/^[A-Za-z0-9_-]{20,256}$/.test(protectionBypass)) throw new Error('Invalid preview transport')
    }
  }

  /** Count raw task transports too; preserve their existing redirects, body,
   * headers and response streaming without introducing a request. */
  private async taskFetch(runId: string, endpoint: "mailbox_operation" | "storage_transfer" | "task_data", input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const measured = runRuntimeTimings.taskRequest(runId, endpoint, init?.method ?? "GET")
    let status: number | undefined
    try {
      const session = this.session.signal
      session.throwIfAborted()
      const response = await this.fetchImpl(input, {
        ...init, signal: init?.signal ? AbortSignal.any([session, init.signal]) : session,
      })
      status = response.status
      if (response.status === 426 && endpoint !== 'storage_transfer') await this.refuseUpgrade(response)
      return response
    } finally { measured(status) }
  }

  /** Only the Mikka server's refusal can retire this daemon's active link. */
  private async refuseUpgrade(response: Response): Promise<never> {
    const refused: unknown = await response.json().catch(() => null)
    const versions = typeof refused === 'object' && refused !== null ? (refused as { daemonVersions?: unknown }).daemonVersions : undefined
    const latest = daemonVersionsSchema.safeParse(versions).data?.latest
    for (const listener of [...this.upgradeListeners]) listener(latest)
    throw new DaemonUpgradeRequiredError(latest, hostedApiUpgrade(refused)?.cause)
  }

  private async send(
    method: string,
    path: string,
    body: unknown,
    token: string | null,
    {
      timeoutMs = 15_000,
      signal, initialRepository,
    }: { timeoutMs?: number; signal?: AbortSignal; initialRepository?: true } = {}
  ): Promise<Response> {
    const route = routeTemplate(path)
    return daemonTracer.span(`${method} ${route}`, { "mikka.route": route, "url.path": route, "http.request.method": method }, async span => {
      const response = await this.sendTraced(method, path, body, token, { timeoutMs, signal, initialRepository })
      span.set("http.response.status_code", response.status)
      if (response.status >= 400) span.set("mikka.outcome", `http_${response.status}`)
      return response
    })
  }

  private async sendTraced(
    method: string,
    path: string,
    body: unknown,
    token: string | null,
    { timeoutMs, signal, initialRepository }: { timeoutMs: number; signal?: AbortSignal; initialRepository?: true },
  ): Promise<Response> {
    const measured = runRuntimeTimings.request(method, path, body)
    let status: number | undefined
    try {
      const session = this.session.signal
      session.throwIfAborted()
      const response = await this.fetchImpl(serverUrl(this.baseUrl, path), {
        method,
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          [CLIENT_VERSION_HEADER]: this.clientVersion,
          ...deviceRequestHeaders(initialRepository),
          ...daemonTracer.headers(),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(this.protectionBypass ? { 'x-vercel-protection-bypass': this.protectionBypass } : {}),
        },
        ...(this.protectionBypass ? { redirect: 'error' as const } : {}),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([session, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      })
      status = response.status
      // Deployment protection is not device-session rejection; never follow it with credentials.
      if (response.redirected || (response.status >= 300 && response.status < 400))
        throw new Error(`Unexpected server redirect (${response.status})`)
      // Any route, including the ones this daemon reads directly: too old to be served.
      if (response.status === 426) await this.refuseUpgrade(response)
      if (response.status === 401) {
        // Only the device API's exact rejection contracts can revoke a saved credential.
        const body: unknown = await response.clone().json().catch(() => null)
        if (!deviceSessionRejection.safeParse(body).success)
          throw new Error("Unexpected device authentication response")
      }
      return response
    } catch (error) {
      if (error instanceof DaemonUpgradeRequiredError) throw error
      throw new ServerUnreachableError(error)
    } finally {
      measured(status)
    }
  }

  private async call<T = undefined>(
    method: string,
    path: string,
    options: CallOptions<T> = {}
  ): Promise<T> {
    const response = await this.send(method, path, options.body, this.credential, options)
    if (response.status === 503 && options.gatewayRequired) {
      const body: unknown = await response.json().catch(() => null)
      if (refusalCode(body) === 'deviceGatewayRequired') throw new DeviceGatewayRequiredError()
    }
    if (response.status >= 500 || response.status === 429)
      throw new ServerUnreachableError(response.status)
    if (response.status === 401) throw new SessionRejectedError()
    if (response.status === 409 && options.claimOf) {
      const body: unknown = await response.json().catch(() => null)
      if (refusalCode(body) === 'deviceSessionRequired') throw new DeviceSessionRequiredError()
      throw new RunNotPinnedHereError(options.claimOf)
    }
    if (!response.ok) {
      const detail = await response
        .json()
        .then((b: unknown) =>
          typeof b === "object" && b !== null && "error" in b
            ? String((b as { error: unknown }).error)
            : undefined
        )
        .catch(() => undefined)
      throw new DaemonError(
        response.status,
        `${method} ${path} failed: ${response.status}${detail ? ` (${detail})` : ""}`,
        { status: response.status, error: detail }
      )
    }
    if (!options.schema) return undefined as T
    const parsed = options.schema.safeParse(options.decodeResponse ? await options.decodeResponse(response) : await response.json())
    if (!parsed.success) {
      throw new DaemonError(
        DAEMON_RPC_ERRORS.serverUnreachable,
        `${method} ${path}: unexpected response from the server`,
        parsed.error.issues
      )
    }
    return parsed.data
  }

  async registerDevice(
    credential: string,
    info: DeviceInfo,
    knownDeviceId?: string
  ) {
    if (this.session.signal.aborted) this.session = new AbortController()
    const current = this.session
    this.credential = credential
    this.registeredDevice = undefined
    const { deviceId, tracing, ownerId, foremanModel } = await this.call("POST", devicePaths.register(), {
      body: { ...info, ...(knownDeviceId ? { deviceId: knownDeviceId } : {}) },
      schema: deviceRegistered,
    })
    if (current !== this.session || this.credential !== credential) throw new ServerUnreachableError('Device session changed')
    this.registeredDevice = deviceId
    return { deviceId, ownerId, foremanModel, tracing: this.serverUrl === CLOUD_SERVER ? tracing : undefined }
  }

  async foreman<A extends DeviceForemanRequest['action']>(
    deviceId: string, request: DeviceForemanRequest & { action: A }, signal: AbortSignal,
  ): Promise<DeviceForemanResponse<A>> {
    signal.throwIfAborted()
    if (!this.credential || this.registeredDevice !== deviceId) throw new SessionRejectedError()
    const response = await this.call<DeviceForemanResponse<DeviceForemanRequest['action']>>('POST', devicePaths.foreman(checkId(deviceId)), {
      body: deviceForemanRequest.parse(request),
      schema: deviceForemanResponses[request.action],
      signal, timeoutMs: 8_000,
    })
    // The same discriminant selected both the response decoder and result type.
    return response as DeviceForemanResponse<A>
  }

  async report(deviceId: string, report: DeviceReport): Promise<DeviceReportResult> {
    return this.call("POST", devicePaths.report(checkId(deviceId)), {
      body: report,
      schema: deviceReportResultSchema,
    })
  }

  async listRepos(deviceId: string) {
    const { repos } = await this.call(
      "GET",
      devicePaths.repos(checkId(deviceId)),
      { schema: deviceReposResponse }
    )
    return repos
  }

  async pendingRuns(deviceId: string, skip: readonly string[] = []) {
    const { runIds } = await this.call(
      "GET",
      devicePaths.pendingRuns(checkId(deviceId)) + (skip.length ? `&${new URLSearchParams({ [COMMANDS_SKIP_PARAM]: skip.join(",") })}` : ""),
      { schema: pendingRunsResponse }
    )
    return runIds
  }

  async claimRun(deviceId: string, runId: string, signal?: AbortSignal, options?: { initialRepository: true }): Promise<RunAssignment> {
    const assignment = await this.call(
      "POST",
      devicePaths.claim(checkId(deviceId), checkId(runId)),
      { schema: deviceClaimSchema, claimOf: runId, signal, initialRepository: options?.initialRepository }
    )
    if (assignment.issueId === null && (assignment.runId !== runId || assignment.deviceId !== deviceId))
      throw new Error('Unexpected standalone thread assignment')
    const model = assignment.modelCredential
    if (model?.kind === 'provider' && new URL(model.baseUrl).protocol === 'http:'
      && new URL(model.baseUrl).origin !== new URL(this.baseUrl).origin) throw new Error('Loopback model gateway unavailable')
    return assignment
  }
  async validateSkillReceipt(runId:string,receiptId:string) {
    return this.call('GET',`/v1/runs/${seg(runId)}/skill-receipt?receiptId=${encodeURIComponent(checkId(receiptId))}`,{schema:skillReceiptRevalidationSchema})
  }
  async localComputerAuthority(deviceId: string, runId: string) {
    return this.call('GET', `${devicePaths.claim(checkId(deviceId), checkId(runId)).replace(/\/claim$/, '')}/computer-authority`, {
      schema: runAssignmentSchema.shape.localComputer.unwrap(),
    })
  }
  async nativeContext(deviceId:string,runId:string,signal?:AbortSignal,requireModelCatalogue?:boolean) {
    return this.call('POST', `${devicePaths.claim(checkId(deviceId),checkId(runId)).replace(/\/claim$/, '')}/subscription`, {body:{action:'context',...(requireModelCatalogue ? {requireModelCatalogue:true} : {})},schema:nativeBrokerContextSchema,signal})
  }

  async threadCheckoutLease(deviceId: string, attemptId: string, key: string, signal: AbortSignal) {
    return this.githubToken(deviceId, new URLSearchParams({ checkoutAttempt: checkId(attemptId), startupRepository: key }), signal)
  }

  async githubLease(deviceId: string, runId: string, signal?: AbortSignal, startupRepository?: string) {
    const query = new URLSearchParams({runId: checkId(runId)})
    if (startupRepository) query.set('startupRepository',startupRepository)
    return this.githubToken(deviceId, query, signal)
  }

  private githubToken(deviceId: string, query: URLSearchParams, signal?: AbortSignal) {
    return this.call('POST', `/v1/devices/${seg(deviceId)}/github-token?${query}`, {
      schema: runGitHubCredentialSchema, signal,
    })
  }

  async beginCapture(runId: string, request: CaptureUploadRequest, signal?: AbortSignal) {
    return this.call("POST", this.captureTransferPath(capturePaths.begin(checkId(runId))), { body: request, schema: captureUploadResponse, signal })
  }

  async resumeCapture(runId: string, captureId: string, signal?: AbortSignal) {
    const path = this.captureTransferPath(capturePaths.upload(checkId(runId), checkId(captureId)))
    return this.call("POST", path, { schema: captureUploadResponse, signal })
  }

  /** Only the managed cloud can authorize a direct storage upload. */
  async sendCapture(runId: string, captureId: string, upload: CaptureUploadResponse["upload"], bytes: Uint8Array, contentType: string, signal?: AbortSignal) {
    const server = upload.target === "server"
    if (!server && this.serverUrl !== CLOUD_SERVER) throw new Error('Capture must be relayed by the selected server')
    const target = server ? serverUrl(this.baseUrl, this.captureTransferPath(capturePaths.upload(checkId(runId), checkId(captureId)))) : upload.url
    const body = bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes as Uint8Array<ArrayBuffer>
      : new Uint8Array(bytes)
    let response: Response
    try {
      response = await this.taskFetch(runId, server ? "task_data" : "storage_transfer", target, {
        method: "PUT",
        headers: server
          ? { "content-type": contentType, [CLIENT_VERSION_HEADER]: this.clientVersion, ...deviceSessionHeaders, ...(this.credential ? { authorization: `Bearer ${this.credential}` } : {}), ...(this.protectionBypass ? { 'x-vercel-protection-bypass': this.protectionBypass } : {}) }
          : upload.headers,
        body,
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000),
      })
    } catch (error) {
      if (error instanceof DaemonUpgradeRequiredError) throw error
      throw new ServerUnreachableError(error)
    }
    if (response.status >= 500 || response.status === 429) throw new ServerUnreachableError(response.status)
    if (response.status === 401 && server) throw new SessionRejectedError()
    if (!response.ok) throw new DaemonError(response.status, `PUT capture failed: ${response.status}`, { status: response.status })
  }

  async completeCapture(runId: string, captureId: string, signal?: AbortSignal) {
    const { capture } = await this.call("POST", capturePaths.complete(checkId(runId), checkId(captureId)), { schema: captureCompleteResponse, timeoutMs: 120_000, signal })
    return capture
  }

  async screenCapture(runId: string, request: ScreenCaptureRequest, signal?: AbortSignal) {
    return this.call("POST", capturePaths.screen(checkId(runId)), { body: request, schema: screenCaptureResponse, signal, timeoutMs: 120_000 })
  }

  async appendRunChunks(runId: string, batch: ChunkBatch) {
    return this.call("POST", devicePaths.runEvents(checkId(runId)), {
      body: batch,
      schema: runEventsAccepted,
    })
  }

  async checkpointRun(runId: string, checkpoint: RunCheckpoint) {
    // Check the serialized upload after masking, including the existing review.
    if (checkpoint.turn?.state === 'ready' && Buffer.byteLength(JSON.stringify(checkpoint)) > RUN_CHECKPOINT_MAX_BODY_BYTES)
      checkpoint = { ...checkpoint, turn: { state: 'tooLarge' } }
    return this.call("POST", devicePaths.runCheckpoint(checkId(runId)), {
      body: checkpoint,
      schema: runCheckpointReceiptFor(runId).optional(),
      decodeResponse: async response => response.status === 204 ? undefined : response.json().catch(() => null),
    })
  }

  async updateRun(runId: string, patch: RunPatch) {
    await this.call("PATCH", devicePaths.runPatch(checkId(runId)), {
      body: patch,
    })
  }

  async deviceGateway(deviceId: string, signal?: AbortSignal) {
    const ticket = await this.call("GET", devicePaths.gateway(checkId(deviceId)), {
      schema: deviceGatewaySchema,
      signal,
      timeoutMs: 10_000,
      // A server without a gateway has no devices: a refusal, not an outage.
      gatewayRequired: true,
    })
    if (this.serverUrl !== CLOUD_SERVER) {
      const server = new URL(canonicalDeviceServer(this.serverUrl))
      const gateway = new URL(ticket.url)
      if (gateway.username || gateway.password || gateway.hash || gateway.host !== server.host ||
        gateway.protocol !== (server.protocol === 'http:' ? 'ws:' : 'wss:')) throw new DeviceGatewayRequiredError()
    }
    return ticket
  }

  async fetchCommands(
    deviceId: string,
    { signal, skipRuns = [], updates, workspaceSkip = [] }: FetchCommandsOptions = {}
  ) {
    return this.call(
      "GET",
      devicePaths.commands(
        checkId(deviceId),
        skipRuns.map(checkId),
        updates && { daemonLatest: updates.daemonLatest, skipDeviceCommands: updates.skipDeviceCommands?.map(checkId) }
      ) + (workspaceSkip.length ? `&skipWorkspaceRequests=${workspaceSkip.map(checkId).join(',')}` : ''),
      { schema: runCommandsResponse, signal }
    )
  }

  async answerWorkspaceRead(deviceId: string, requestId: string, receipt: WorkspaceReadReceipt, options: { expiresAt: string; signal?: AbortSignal }) {
    // One bounded delivery operation: a transient 5xx/network error cannot
    // strand a request while the push socket stays open. Keep source only in
    // memory, retry at most twice, and stop at the original request deadline.
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = Date.parse(options.expiresAt) - Date.now()
      options.signal?.throwIfAborted()
      if (remaining <= 0) throw new ServerUnreachableError('Workspace receipt expired')
      try {
        await this.call('POST', `/v1/devices/${checkId(deviceId)}/workspace/requests/${checkId(requestId)}`, {
          body: receipt, signal: options.signal, timeoutMs: Math.min(4000, remaining),
        })
        return
      } catch (error) {
        if (!(error instanceof ServerUnreachableError) || error.cause === 429 || attempt === 2) throw error
      }
    }
  }

  async ackCommands(deviceId: string, delivered: string[], refusedSteers: string[] = [],
    threadCheckout?: RunCommandsAck['threadCheckout'], signal?: AbortSignal) {
    if (!delivered.length && !refusedSteers.length && !threadCheckout) return
    await this.call("POST", devicePaths.commandsAck(checkId(deviceId)), {
      body: { delivered, ...(refusedSteers.length ? { refusedSteers } : {}), threadCheckout }, signal,
    })
  }

  async completeRun(runId: string, completion: RunCompletion) {
    try {
      await this.call("POST", runCompletePath(checkId(runId)), { body: completion })
    } catch (error) {
      // A different replica may still have the old completion schema. Keep
      // the exact receipt in the outbox for at most one execution lease.
      const point = completion.report.safePoint
      if (error instanceof DaemonError && error.code === 400 && refusalCode(error.data) === "Invalid completion." &&
        point?.session === "not_started" && runCompletion.safeParse(completion).success &&
        Date.now() < Date.parse(point.observedAt) + RUN_LEASE_MS) {
        throw new ServerUnreachableError(error)
      }
      throw error
    }
  }
}

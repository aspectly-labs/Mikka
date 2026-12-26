import 'server-only'
import { createHash } from 'node:crypto'
import { AuthenticationError, NotFoundError, Sandbox, SandboxNotFoundError, type SandboxApiOpts, type SandboxInfo } from 'e2b'
import { readEnv } from '@/lib/env/server'
import { E2BKeyError } from '@/lib/secrets/flag'
import { isMachineSize, type MachineSize } from './machine-pricing'

export type InstantValue = Date | string | number | null
type TerminalRunStatus = 'succeeded' | 'failed' | 'stopped' | 'cancelled'
type ActiveRunStatus = 'queued' | 'preparing' | 'running' | 'waiting_input'

const TERMINAL_STATUSES = new Set<string>(['succeeded', 'failed', 'stopped', 'cancelled'])
const ACTIVE_STATUSES = new Set<string>(['queued', 'preparing', 'running', 'waiting_input'])

export const isTerminalRunStatus = (status: string | null | undefined): status is TerminalRunStatus =>
  typeof status === 'string' && TERMINAL_STATUSES.has(status)

export const isActiveRunStatus = (status: string | null | undefined): status is ActiveRunStatus =>
  typeof status === 'string' && ACTIVE_STATUSES.has(status)

export const timestampMs = (value: InstantValue | undefined): number =>
  value == null ? 0 : value instanceof Date ? value.getTime() : new Date(value).getTime()

export const isTimestampLive = (value: InstantValue | undefined, now = Date.now()): boolean =>
  value != null && timestampMs(value) > now

export const lifecycleRetryDelayMs = (failures: number): number =>
  Math.min(300_000, 5_000 * 2 ** Math.min(Math.max(failures, 1) - 1, 6))

export const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex')

export type ThreadMachineLifecycleMetadata = {
  owner?: 'run-recovery'; phase?: string; reason?: string; failures?: number
  /** Start/connect retry backoff is separate from lifecycle operation retry backoff. */
  startFailures?: number
  sponsoredUntil?: string; sponsoredChunks?: number; sponsoredAppliedChunks?: number
  sponsoredSize?: string; sponsoredUnfunded?: boolean; portableCompute?: boolean
  sponsoredRestore?: unknown; sponsoredInstanceId?: string
  sponsoredPreviousRun?: string; sponsoredPreviousOperation?: string
  portableWorkspaceCapture?: string; portableWorkspaceCaptureId?: string
  portableWorkspaceCaptureUntil?: number | string; portableWorkspaceRestorePending?: boolean
  pausedAt?: number; executionDeadline?: number; providerDeadline?: number | null
  observedStatus?: string; observedStop?: boolean; observedClosed?: boolean
  reconcileId?: string; reconcileUntil?: number; reconcileVersion?: number
  handoffRunId?: string; handoffUntil?: number; transferredAt?: string
  providerMissingAt?: number; providerMissingReceipt?: string; creationMissingAt?: number
  /** Written before provider I/O by the create path whose external request is lease-gated. */
  creationProof?: 'lease_v1'
  stoppedBeforeClaim?: boolean
  requiresNativeExit?: boolean
  computeSource?: 'database_estimate' | 'provider_started_at_estimate' | 'unconfirmed_creation_interval'
}

type ThreadMachineBase = {
  runId: string; ownerId: string; workspaceId: string; botId: string; issueId: string | null
  snapshotId: string; templateKind: string | null; operationId: string
  deviceId: string | null; repoId: string | null; epoch: number
  workerLeaseId: string | null; workerLeaseUntil: InstantValue
  runningSince: InstantValue; computeSeconds: string | number
  lastActiveAt: InstantValue; lifecycleAt: InstantValue; lifecycle: ThreadMachineLifecycleMetadata
  snapshotState: string; snapshotOperationId: string | null
  filesystemSnapshotId: string | null; environmentSnapshotId: string | null
  restoreStartedAt: InstantValue; keepAwake?: boolean
}

/** Narrow discriminated union for a thread machine row parsed at the DB boundary. */
export type BoundThreadMachine = ThreadMachineBase & { state: 'starting' | 'running' | 'paused' | 'error'; sandboxId: string }
type UnboundThreadMachine = ThreadMachineBase & { state: 'starting' | 'restore' | 'error'; sandboxId: null }
type EndedThreadMachine = ThreadMachineBase & { state: 'ended'; sandboxId: string | null }
export type ThreadMachineRecord = BoundThreadMachine | UnboundThreadMachine | EndedThreadMachine

export const isBoundThreadMachine = (machine: ThreadMachineRecord | null | undefined): machine is BoundThreadMachine =>
  Boolean(machine && machine.state !== 'ended' && machine.sandboxId)

/** Discriminated provider observation: paused and missing sandboxes never carry an active endAt. */
export type E2bProviderInfo =
  | { state: 'running'; endAt: number | null }
  | { state: 'paused'; endAt: null }
  | { state: 'missing'; endAt: null }

export type E2bCreatedSandbox =
  | { sandboxId: string; state: 'running'; startedAt: number; endAt: number }
  | { sandboxId: string; state: 'paused'; startedAt: number; endAt: null }

type E2bAllocationLookup = { kind: 'found'; sandbox: SandboxInfo } | { kind: 'missing' }
export type ThreadLifecycleStopCause = 'task_closed' | 'execution_lease_lost' | 'provider_paused'

export type ThreadLifecycleDecision =
  | { action: 'stop' | 'recover'; at: number; reason: ThreadLifecycleStopCause }
  | { action: 'keep' | 'pause'; at: number; reason: string }
  | { action: 'retire'; at: null; reason: string }
  | { action: 'wait' | 'missing'; at: number | null; reason: string }

export type ParkThreadMachineResult = { reviewHeldUntil: number } | undefined
export type ThreadMachineActionResult = { runId: string; state: string }

/** Narrow boundary-parsed representation of sponsored machine lifecycle JSONB. */
export type SponsoredLifecycleState = {
  deadlineMs: number | null; chunks: number; appliedChunks: number | null
  unfunded: boolean; metered: boolean; size: MachineSize | null
}

export function parseSponsoredLifecycleState(lifecycle: ThreadMachineLifecycleMetadata | Record<string, unknown>): SponsoredLifecycleState {
  const rawDeadline = typeof lifecycle.sponsoredUntil === 'string' ? Date.parse(lifecycle.sponsoredUntil) : NaN
  return {
    deadlineMs: Number.isFinite(rawDeadline) ? rawDeadline : null,
    chunks: typeof lifecycle.sponsoredChunks === 'number' && Number.isSafeInteger(lifecycle.sponsoredChunks) ? lifecycle.sponsoredChunks : 1,
    appliedChunks: typeof lifecycle.sponsoredAppliedChunks === 'number' ? lifecycle.sponsoredAppliedChunks : null,
    unfunded: lifecycle.sponsoredUnfunded === true,
    metered: lifecycle.portableCompute === true,
    size: isMachineSize(lifecycle.sponsoredSize) ? lifecycle.sponsoredSize : null,
  }
}

/** Single canonical HTTP-status extraction across E2B SDK errors and mock errors. */
export function e2bErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const raw = (error as { status?: unknown; statusCode?: unknown }).status ?? (error as { statusCode?: unknown }).statusCode
  return typeof raw === 'number' ? raw : undefined
}

export const isE2bSandboxGone = (error: unknown): boolean =>
  error instanceof SandboxNotFoundError || error instanceof NotFoundError || e2bErrorStatus(error) === 404

export const isE2bSnapshotUnusable = (error: unknown): boolean =>
  isE2bSandboxGone(error) || e2bErrorStatus(error) === 400

export function isE2bDefinitiveRefusal(error: unknown): boolean {
  const cause = error instanceof E2BKeyError && error.cause ? error.cause : error
  if (cause instanceof AuthenticationError || isE2bSandboxGone(cause)) return true
  const status = e2bErrorStatus(cause)
  return status === 400 || status === 401 || status === 403
}

/** Canonical E2B SDK request options carrying the configured HTTPS proxy. */
export function e2bApiOptions<T extends Record<string, unknown> = Record<string, never>>(apiKey: string, extra?: T): SandboxApiOpts & T {
  return { apiKey, proxy: readEnv('HTTPS_PROXY') ?? readEnv('https_proxy'), ...(extra as T) }
}

/** Boundary lookup verifying a unique E2B allocation matching exact metadata. */
export async function findUniqueE2bSandbox(
  metadata: Record<string, string>,
  opts: SandboxApiOpts,
  onAmbiguous: () => Error,
  wrap: <T>(operation: () => Promise<T>) => Promise<T> = operation => operation(),
): Promise<E2bAllocationLookup> {
  const pages = Sandbox.list({ ...opts, limit: 2, query: { metadata, state: ['running', 'paused'] } })
  const matches = await wrap(() => pages.nextItems(opts))
  if (matches.length > 1 || pages.hasNext
    || matches.some(item => Object.entries(metadata).some(([key, value]) => item.metadata[key] !== value))) throw onAmbiguous()
  return matches[0] ? { kind: 'found', sandbox: matches[0] } : { kind: 'missing' }
}

/** Validate an HTTPS cloud worker origin URL with no embedded credentials. */
export function validateHttpsWorkerOrigin(rawUrl: string | undefined, rejectQueryOrHash = false): URL | null {
  const url = URL.parse(rawUrl ?? '')
  if (!url || url.protocol !== 'https:' || url.username || url.password) return null
  if (rejectQueryOrHash && (url.search || url.hash)) return null
  return url
}

/** Teardown-only helper: cancel a stream or reader whose lock/error state must not mask a primary outcome. */
export const cancelQuietly = (target?: { cancel(): Promise<unknown> } | null) =>
  // boundary-fallback: stream or reader may already be consumed, closed, or errored during teardown
  target?.cancel().catch(() => undefined)

/** Teardown-only helper for rethrowing catch blocks: roll back without masking the primary error on a broken connection. */
export const rollbackAfterError = (client: { query(sql: string): Promise<unknown> }) =>
  // boundary-fallback: preserve primary transaction error if ROLLBACK fails on a broken connection
  client.query('ROLLBACK').catch(() => undefined)

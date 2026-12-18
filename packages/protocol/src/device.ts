// Daemon <-> server link (ADR 0016): the REST routes a daemon calls on the
// API server, with their request and response schemas. The daemon's
// `HttpServerLink` and the server's `routes/devices.ts` both use these;
// nobody re-declares a shape.
//
// Auth:
//   - device routes (`/v1/devices/...`): the daemon's session from
//     `mikka daemon login` (Better Auth device authorization, RFC 8628),
//     sent as `Authorization: Bearer <session token>`; only the device's
//     owner may call them.
//   - run routes (`/v1/runs/:runId/...`): the same device session; only the
//     owner of the device the run is pinned to may call them. Agents hold no
//     server credential: they hand in to the local daemon, and only the
//     daemon talks to the server.
// Every call carries the client version header (ADR 0011).
//
// Naming (firm): the machine is a `device`; agents are named by `harness`.
import { z } from "zod"
import {
  DEVICE_SESSION_HEADER as deviceSessionHeader,
  DEVICE_SESSION_VERSION as deviceSessionVersion,
  MIN_DAEMON_VERSION as minDaemonVersion,
  SOURCE_DAEMON_VERSION as sourceDaemonVersion,
} from './version-constants.mjs'
import { taskMcpServerSchema } from './task-mcp'
import { mcpDeviceCheckCommandSchema, mcpDeviceCheckReceiptSchema } from './mcp-check'
import { workspaceReadCommand } from './coding-workspace'

import { modelNameSchema, runPolicySchema } from "./agent-policy"
import { signedPolicySnapshotSchema } from "./policy-snapshot"
import { harnessInfoSchema, harnessSchema } from "./harness"
import { quotaSnapshotSchema } from "./quota"
import { codexGoalBindingSchema, runStopReason, runBenchmarkContext } from "./run"
import { MAX_PROFILE_SKILLS_PER_RUN, MAX_SKILLS_PER_RUN, profileRunSkillSchema, runSkillSchema } from "./skill"
import { skillAssignmentReceiptSchema } from './skill-artifact'
import { sanitizeTraceContext } from './trace-context'
import { nativeBrokerContextSchema, nativeLeaseSchema } from './subscription'
import { mailboxCatalogueSchema } from './mailbox'
import { taskSecretAccessSchema } from './task-secrets'
import { taskBranchSchema } from './orchestrator'

const id = z.string().min(1).max(64)
const isoTime = z.iso.datetime({ offset: true })

/** Static canonical tool metadata, prepared in the existing authorized claim.
 * A schema is not an authorization grant and contains no task data or token. */
export const runDecisionCatalogueSchema = z.object({
  version: z.literal(1),
  tool: z.object({
    name: z.literal('record_decision'),
    title: z.string().min(1).max(200),
    description: z.string().min(1).max(2000),
    inputSchema: z.object({ type: z.literal('object') }).passthrough(),
    annotations: z.object({ idempotentHint: z.literal(true) }).strict(),
  }).strict(),
}).strict().refine(value => new TextEncoder().encode(JSON.stringify(value)).length <= 32_768,
  { message: 'Prepared decision catalogue is bounded' })

/**
 * The daemon's local lease for a run it claimed: how long it keeps the run
 * without a confirmed session. The server's lease follows the session
 * ({@link SESSION_LEASE_MS}).
 */
export const RUN_LEASE_MS = 90_000

type Instant = string | number | Date | null | undefined
const instant = (value: Instant) => value === null || value === undefined ? NaN
  : value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value)

/** Session columns of a device row, as the gateway last reported them. */
export interface DeviceSessionState {
  sessionOpenedAt: Instant
  sessionClosedAt: Instant
}

/**
 * A device is online while its gateway socket is open: the gateway reported
 * `connected` and has not reported `disconnected` since (decision 2026-11-17-2215).
 */
export function isDeviceOnline(device: DeviceSessionState): boolean {
  const opened = instant(device.sessionOpenedAt)
  if (!Number.isFinite(opened)) return false
  const closed = instant(device.sessionClosedAt)
  return !Number.isFinite(closed) || closed < opened
}

/** "设备 n/m 在线": how many of the user's devices are online. */
export function devicesOnline(
  devices: readonly DeviceSessionState[],
): { online: number; total: number } {
  return {
    online: devices.filter((d) => isDeviceOnline(d)).length,
    total: devices.length,
  }
}

// --- Routes ---------------------------------------------------------------

const seg = encodeURIComponent

export const DEVICE_ROUTES = {
  register: "/v1/devices/register",
  report: "/v1/devices/:deviceId/report",
  repos: "/v1/devices/:deviceId/repos",
  pendingRuns: "/v1/devices/:deviceId/runs",
  claim: "/v1/devices/:deviceId/runs/:runId/claim",
  commands: "/v1/devices/:deviceId/commands",
  commandsAck: "/v1/devices/:deviceId/commands/ack",
  runEvents: "/v1/runs/:runId/events",
  runPatch: "/v1/runs/:runId",
  runCheckpoint: "/v1/runs/:runId/checkpoint",
} as const

export const devicePaths = {
  register: () => DEVICE_ROUTES.register,
  report: (deviceId: string) => `/v1/devices/${seg(deviceId)}/report`,
  repos: (deviceId: string) => `/v1/devices/${seg(deviceId)}/repos`,
  pendingRuns: (deviceId: string) =>
    `/v1/devices/${seg(deviceId)}/runs?state=queued`,
  claim: (deviceId: string, runId: string) =>
    `/v1/devices/${seg(deviceId)}/runs/${seg(runId)}/claim`,
  commands: (
    deviceId: string,
    waitSeconds: number,
    skipRuns: readonly string[] = [],
    updates?: { daemonLatest: string; skipDeviceCommands?: readonly string[] },
  ) =>
    `/v1/devices/${seg(deviceId)}/commands?wait=${waitSeconds}` +
    (skipRuns.length
      ? `&${COMMANDS_SKIP_PARAM}=${skipRuns.map(seg).join(",")}`
      : "") +
    (updates
      ? `&${COMMANDS_DAEMON_LATEST_PARAM}=${seg(updates.daemonLatest)}` +
        (updates.skipDeviceCommands?.length ? `&${COMMANDS_SKIP_DEVICE_COMMANDS_PARAM}=${updates.skipDeviceCommands.map(seg).join(",")}` : "")
      : ""),
  commandsAck: (deviceId: string) =>
    `/v1/devices/${seg(deviceId)}/commands/ack`,
  gateway: (deviceId: string) => `/v1/devices/${seg(deviceId)}/gateway`,
  runEvents: (runId: string) => `/v1/runs/${seg(runId)}/events`,
  runPatch: (runId: string) => `/v1/runs/${seg(runId)}`,
  runCheckpoint: (runId: string) => `/v1/runs/${seg(runId)}/checkpoint`,
}

// --- Registration ---------------------------------------------------------

/** `POST /v1/devices/register` */
export const deviceComputerCapability = z.object({ installed: z.boolean(), version: z.string().max(100).nullable() }).strict()
/**
 * What this machine can run (2026-10-31, devices are runners): the daemon
 * installs its own pinned harnesses, so this reports their install state,
 * never which agents the person installed.
 */
export const deviceRunnerCapability = z.object({
  os: z.string().max(50),
  arch: z.string().max(50),
  freeDiskBytes: z.number().int().nonnegative().nullable(),
  docker: z.boolean(),
  harnesses: z.array(z.object({
    harness: harnessSchema,
    state: z.enum(["installed", "not_installed", "unsupported"]),
    version: z.string().max(100),
  })).max(20),
})
export type DeviceRunnerCapability = z.infer<typeof deviceRunnerCapability>
export const deviceRegistration = z.object({
  deviceType: z.enum(["laptop", "server"]).optional(),
  name: z.string().trim().min(1).max(200),
  hostname: z.string().max(255).nullable().optional(),
  platform: z.string().max(50),
  arch: z.string().max(50),
  daemonVersion: z.string().max(50),
  protocolVersion: z.number().int(),
  harnesses: z.array(harnessInfoSchema).max(20),
  computerUse: deviceComputerCapability.optional(),
  runner: deviceRunnerCapability.optional(),
  /**
   * This machine's one device id, the same in every workspace (ADR ORV-284).
   * Registering with it in another workspace joins the same device there.
   * An id the server does not know yet becomes the new device's id; another
   * person's id registers a new device.
   */
  deviceId: id.optional(),
  /** Needed only when the user belongs to more than one workspace. */
  workspaceId: z.uuid().optional(),
})
export type DeviceRegistration = z.infer<typeof deviceRegistration>

export const deviceRegistered = z.object({
  deviceId: id,
  workspaceId: z.uuid(),
  /** Where the daemon sends traces of its own operations (docs/operations/tracing.md, "Daemon"). Only a public project token. */
  tracing: z.object({
    endpoint: z.url().max(512),
    projectToken: z.string().regex(/^phc_[A-Za-z0-9_-]{8,128}$/),
    sampleRate: z.number().min(0).max(1),
    environment: z.enum(['production', 'preview', 'dev']).optional(),
  }).optional().catch(undefined),
})
export type DeviceRegistered = z.infer<typeof deviceRegistered>

// --- Device session --------------------------------------------------------

/**
 * A daemon works only while it holds its device gateway socket (decision
 * 2026-11-17-2215). The socket is the device's session: the gateway reports
 * when it opens and closes, and a run's lease lasts as long as that session.
 * There is no heartbeat and no fallback poll.
 *
 * Every device request carries this header. A request without it, or with an
 * older value, gets 426 `daemonUpgradeRequired`.
 */
export const DEVICE_SESSION_HEADER = deviceSessionHeader
export const DEVICE_SESSION_VERSION = deviceSessionVersion

/** The daemon pings its gateway socket this often; the gateway answers without waking. */
export const DEVICE_GATEWAY_PING_MS = 10_000
/** No message (pong or work) for this long: the daemon drops and redials the socket. */
export const DEVICE_GATEWAY_SILENCE_MS = 30_000
/** Redial backoff: from 0.5 s, doubling, capped at 30 s, with jitter. */
export const DEVICE_GATEWAY_RETRY_MIN_MS = 500
export const DEVICE_GATEWAY_RETRY_MAX_MS = 30_000
/**
 * The gateway reports a closed socket after this grace, unless a new socket
 * opens first. The daemon keeps its runs for {@link DEVICE_SESSION_LOCAL_GRACE_MS}
 * without a socket, which covers this grace plus the report.
 */
export const DEVICE_SESSION_CLOSE_GRACE_MS = 30_000
export const DEVICE_SESSION_LOCAL_GRACE_MS = 60_000
/** WebSocket close code: this daemon must update before it can be used. */
export const DEVICE_GATEWAY_UPDATE_REQUIRED_CODE = 4001

/**
 * Upper bound of a session lease in the database. The lease really ends when
 * the session closes; each `connected` report extends live leases again.
 */
export const SESSION_LEASE_MS = 7 * 24 * 60 * 60 * 1000

/** Gateway → application: `POST /v1/internal/device-sessions/:deviceId`, `Bearer` the gateway push secret. */
export const deviceSessionReportSchema = z.object({
  state: z.enum(['connected', 'disconnected']),
  /** When the socket opened, or closed (or last answered a ping). */
  at: isoTime,
  /** One value per socket; a report for an older socket never overrides a newer one. */
  socketId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
}).strict()
export type DeviceSessionReport = z.infer<typeof deviceSessionReportSchema>



/**
 * Oldest local daemon the server serves. Older released clients cannot access
 * device business routes or register again, even with a fresh login.
 */
export const MIN_DAEMON_VERSION = minDaemonVersion
/** packages/daemon/package.json's version: a daemon run from source (dev, E2E). Releases are 0.0.<run number>. */
export const SOURCE_DAEMON_VERSION = sourceDaemonVersion
const stableVersion = z.string().regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/)
/** What the server tells a daemon about releases: it updates when idle if `latest` is newer. */
export const daemonVersionsSchema = z.object({ min: stableVersion, latest: stableVersion.optional() })
export type DaemonVersions = z.infer<typeof daemonVersionsSchema>
/** The daemon's last failed automatic update; the old version keeps running. Codes only, never npm output. */
export const daemonUpdateFailureSchema = z.object({ version: stableVersion, code: z.enum(['install_failed', 'restart_failed']), at: isoTime })
export type DaemonUpdateFailure = z.infer<typeof daemonUpdateFailureSchema>

/**
 * `POST /v1/devices/:deviceId/report`: what changed on the device, sent once
 * when it changes (and once per session after the socket opens). It renews
 * nothing; leases follow the session.
 */
export const deviceManagementCommand = z.object({ id: z.uuid(), kind: z.enum(['redetect', 'restart', 'update', 'uninstall']) })
export type DeviceManagementCommand = z.infer<typeof deviceManagementCommand>
export const deviceReportSchema = z.object({
  mcpChecks: z.array(mcpDeviceCheckReceiptSchema).max(1).optional(),
  completedDeviceCommands: z.array(z.uuid()).max(100).optional(),
  failedDeviceCommands: z.array(z.object({ id: z.uuid(), error: z.string().max(500) })).max(100).optional(),
  harnesses: z.array(harnessInfoSchema).max(20).optional(),
  computerUse: deviceComputerCapability.optional(),
  runner: deviceRunnerCapability.optional(),
  deviceType: z.enum(["laptop", "server"]).optional(),
  worktreeDiskBytes: z.number().int().nonnegative().optional(),
  /** Subscription windows read on this device. Numbers only, never a vendor credential (ADR 0027). */
  quotas: z.array(quotaSnapshotSchema).max(6).optional(),
  /** Null once no automatic update has failed since the last success. */
  updateFailure: daemonUpdateFailureSchema.nullable().optional(),
  /** A cloud worker asks for its next token once, an hour before the current one expires. */
  rotateCloudCredential: z.literal(true).optional(),
})
export type DeviceReport = z.input<typeof deviceReportSchema>

export const deviceReportResultSchema = z.object({
  deviceCommands: z.array(deviceManagementCommand).max(1).optional(),
  /** Short-lived cloud device token, returned only over its authenticated link. */
  cloudCredential: z.string().regex(/^orv_[A-Za-z0-9_-]{43}$/).optional(),
  cloudCredentialExpiresAt: isoTime.optional(),
  /** A malformed value is dropped, never a failed report. */
  daemonVersions: daemonVersionsSchema.optional().catch(undefined),
})
export type DeviceReportResult = z.input<typeof deviceReportResultSchema>

/**
 * `GET /v1/devices/:deviceId/gateway`: the ticket for the device session
 * socket. A server without a gateway answers 503 `deviceGatewayRequired`; it
 * has no devices. Work, run controls, computer reviews and Coordinator tool
 * results are always pushed over the socket.
 */
export const deviceGatewaySchema = z.object({
  url: z.string().url(),
  protocol: z.string().regex(/^mikka-ticket-[0-9]+-[a-f0-9]{64}$/),
  /** Cloud workers only: when the current device token expires. */
  cloudCredentialExpiresAt: isoTime.optional(),
})
export type DeviceGatewayTicket = z.infer<typeof deviceGatewaySchema>

// --- Checkpoints ------------------------------------------------------------

/** Largest gzipped checkpoint patch the server keeps. */
export const RUN_CHECKPOINT_MAX_BYTES = 8 * 1024 * 1024
/** This daemon enforces requireWorktreeContinuation before starting an agent. */
export const RECOVERY_WORKTREE_HEADER = 'x-mikka-recovery-worktree'
/** Longest an automatic cross-machine recovery uses an uploaded snapshot. */
export const RUN_CHECKPOINT_RECOVERY_MAX_AGE_MS = 30 * 60_000

/**
 * A run's work in progress, saved by the daemon (never the agent) after
 * tool calls and on a timer, so another machine can take the run over when
 * this one goes offline. The server keeps the latest one per run.
 */
export const runCheckpointSchema = z.object({
  /** The commit the run's worktree started from. */
  baseCommit: z.string().regex(/^[0-9a-f]{40,64}$/),
  /**
   * `git diff --binary` from `baseCommit` to the whole worktree (tracked
   * and untracked files, ignored ones left out, the agent's own commits
   * included), gzipped, base64.
   */
  patch: z.string().max(Math.ceil((RUN_CHECKPOINT_MAX_BYTES * 4) / 3) + 4),
  /** Files the patch touches. */
  files: z.number().int().nonnegative(),
  takenAt: isoTime,
  /** The latest tree could not be checkpointed; it supersedes older patches. */
  unavailableReason: z.literal('too_large').optional(),
  /** Full-source review proof is optional and independently validated. It is
   * consumed in memory, never retained in recovery records or claim payloads. */
  review: z.unknown().optional(),
})
export type RunCheckpoint = z.infer<typeof runCheckpointSchema>

/** The authenticated upload's persisted server time, never the device clock.
 * Older servers return no receipt; that cannot certify a final archive. */
export const runCheckpointReceiptSchema = z.object({
  runId: id,
  takenAt: z.iso.datetime({ precision: 3 }),
}).strict()
export type RunCheckpointReceipt = z.infer<typeof runCheckpointReceiptSchema>

// --- Repository settings ---------------------------------------------------

export const setupRecipeSchema = z.object({
  /** Paths relative to the main checkout copied into each new worktree. */
  copyFiles: z.array(z.string().max(1_000)).max(200),
  /** Shell command run in the worktree, e.g. `bun install`. */
  command: z.string().max(2_000).optional(),
  /** Optional command to refresh an environment restored from its prebuilt snapshot. */
  maintenance: z.string().max(2_000).optional(),
  /** Legacy: nobody approves a recipe (ADR 2026-11-27-1615) and the daemon
   * runs it either way. Still sent, as true, for released daemons that skip
   * a recipe whose flag is false. */
  approved: z.boolean(),
})
export type SetupRecipe = z.infer<typeof setupRecipeSchema>

/** A recipe as the server sends it to a daemon: `approved` is always true, so
 * a released daemon also runs one stored before approval was removed. */
export function runnableSetup(recipe: SetupRecipe): SetupRecipe {
  return { ...recipe, approved: true }
}

export const REPO_ORIGIN_HEADER = "x-mikka-repo-origin-check"
/** Supports task-free claims with a server-bound thread and isolated workspace. */
export const STANDALONE_THREAD_HEADER = "x-mikka-standalone-thread"
/** #4072: negotiate pre-launch cancellation separately from basic Thread support. */
export const STANDALONE_PRELAUNCH_HEADER = "x-mikka-standalone-prelaunch"
export const ENVIRONMENT_SNAPSHOT_HEADER = "x-mikka-environment-snapshot"
export const PORTABLE_TASK_WORKSPACE_HEADER = "x-mikka-portable-task-workspace"
export const portableTaskWorkspaceReceiptSchema = z.strictObject({
  size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  headSha: z.string().regex(/^[a-f0-9]{40}$/),
})
export const ENVIRONMENT_REPOSITORIES_HEADER = 'x-mikka-environment-repositories'
export const PROJECT_ENVIRONMENT_HEADER = "x-mikka-project-environment"
export const CLAUDE_GOAL_HEADER = 'x-mikka-claude-goal'
export const CODEX_GOAL_HEADER = 'x-mikka-codex-goal'
export const CODEX_GOAL_RESUME_HEADER = 'x-mikka-codex-goal-resume'

/** Sent by a daemon that injects `modelCredential`; a run frozen on an API key is handed only to one. */
export const MODEL_CREDENTIAL_HEADER = "x-mikka-model-credential"
/** Accepts a run-scoped gateway token over the same host's configured HTTP loopback origin. */
export const MODEL_GATEWAY_LOOPBACK_HEADER = "x-mikka-model-gateway-loopback"
/** The daemon accepts credentials prepared in the claim response (#1505). */
export const RUN_CREDENTIALS_HEADER = "x-mikka-run-credentials"
/** Only the first cloud claim can replace that sync's repository discovery. */
export const INITIAL_REPOSITORY_HEADER = "x-mikka-initial-repository"
/** The daemon accepts a configured prefix in the task's GitHub delivery branch. */
export const NATIVE_PR_SUBSCRIPTIONS_HEADER = "x-mikka-native-pr-subscriptions"
export const CUSTOM_TASK_BRANCH_HEADER = "x-mikka-custom-task-branch"

const credentialKey = z.string().min(1).max(4_096).refine(value => !/[\r\n\0]/.test(value))
/** Background refresh response; null means the provider set no expiry. */
export const runGitHubCredentialSchema = z.object({ token: credentialKey, expiresAt: isoTime.nullable() }).strip()
const credentialBaseUrl = z.url().max(500).refine(value => {
  const url = new URL(value)
  return !url.username && !url.password && !url.search && !url.hash
    && (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
})

/**
 * The model credential a run is given at claim (orchestration.md § 6): an
 * API key, or a provider's base URL, protocol and key. The daemon's
 * `RunCredential` (packages/daemon/src/agents/run-credential.ts).
 */
export const runModelCredentialSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("api_key"), key: credentialKey }).strict(),
  z.object({ kind: z.literal("provider"), protocol: z.enum(["anthropic", "openai"]), baseUrl: credentialBaseUrl, key: credentialKey }).strict().refine(value => {
    const url = new URL(value.baseUrl)
    if (url.protocol === "https:") return true
    const path = value.protocol === "anthropic" ? "/api/model-gateway/anthropic" : "/api/model-gateway/openai/v1"
    return /^mkg_[A-Za-z0-9_-]{43}$/.test(value.key) && url.pathname.endsWith(path)
      && /^(?:\/[A-Za-z0-9_-]+)*$/.test(url.pathname.slice(0, -path.length))
  }),
])
export type RunModelCredential = z.infer<typeof runModelCredentialSchema>

/** Native subscriptions and standalone CLI runs use a scoped model gateway credential. */
export function isSubscriptionGatewayCredential(credential: RunModelCredential | undefined, protocol: 'anthropic' | 'openai'): credential is Extract<RunModelCredential, { kind: 'provider' }> {
  if (credential?.kind !== 'provider' || credential.protocol !== protocol ||
      !/^mkg_[A-Za-z0-9_-]{43}$/.test(credential.key) || !runModelCredentialSchema.safeParse(credential).success) return false
  const path = protocol === 'anthropic' ? '/api/model-gateway/anthropic' : '/api/model-gateway/openai/v1'
  return URL.parse(credential.baseUrl)?.pathname.endsWith(path) === true
}


const hasGitIdentityForbiddenChar = (value: string) =>
  [...value].some(char => {
    const code = char.charCodeAt(0)
    return code < 0x20 || code === 0x7f || char === "<" || char === ">"
  })

/** Commit author/committer name: <= 100 chars non-empty after trim, or "" for default fallback. */
export const gitAuthorNameSchema = z
  .string()
  .refine(value => value === "" || value.trim().length > 0, { message: "Invalid git author name" })
  .transform(value => value.trim())
  .pipe(z.string().max(100).refine(value => !hasGitIdentityForbiddenChar(value), { message: "Invalid git author name" }))

/** Commit author/committer email: valid email (<= 254 chars) or "" for default fallback. */
export const gitAuthorEmailSchema = z
  .string()
  .refine(value => value === "" || value.trim().length > 0, { message: "Invalid git author email" })
  .transform(value => value.trim())
  .pipe(
    z.string().max(254).refine(
      value => value === "" || (!hasGitIdentityForbiddenChar(value) && z.email().safeParse(value).success),
      { message: "Invalid git author email" },
    ),
  )

/** Resolved non-empty Git identity delivered to a run at claim time. */
export const runGitIdentitySchema = z.strictObject({
  name: gitAuthorNameSchema.pipe(z.string().min(1)).optional(),
  email: gitAuthorEmailSchema.pipe(z.string().min(1)).optional(),
})
export type RunGitIdentity = z.infer<typeof runGitIdentitySchema>

/** A repository record and its identity-scoped settings. */
export const deviceRepoSchema = z.object({
  repoId: id,
  name: z.string().max(500),
  /** Logical repository key; only trusted cloud runtimes use an absolute path. */
  path: z.string().min(1).max(4_000),
  remoteUrl: z.string().max(2_000).nullable().optional(),
  setup: setupRecipeSchema.optional(),
  /** Domains agents may reach in this repo, on top of the harness's own. */
  networkAllow: z.array(z.string().min(1).max(253)).max(200).optional(),
  /** Push run branches after a verified hand-in ("always for this repo"). */
  push: z
    .object({
      approved: z.boolean(),
      remote: z.string().min(1).max(200).optional(),
    })
    .optional(),
})
export type DeviceRepo = z.infer<typeof deviceRepoSchema>

/** `GET /v1/devices/:deviceId/repos` */
export const deviceReposResponse = z.object({
  repos: z.array(deviceRepoSchema),
})

// --- Runs -----------------------------------------------------------------

/** `GET /v1/devices/:deviceId/runs?state=queued` */
export const pendingRunsResponse = z.object({ runIds: z.array(id) })

/**
 * What an agent run is for (ADR 0012, ADR ORV-205). Must match `RUN_KINDS` in
 * packages/db, which owns the column.
 */
export const RUN_KINDS = ["implement", "acceptance", "fix", "plan"] as const
export type RunKind = (typeof RUN_KINDS)[number]

/** `POST /v1/devices/:deviceId/runs/:runId/claim`: what the daemon gets. */
export const runAssignmentSchema = z.object({
  portableTaskWorkspace: portableTaskWorkspaceReceiptSchema.optional(),
  /** The server handles native model observations without transitioning run state. */
  acceptsModelObservations: z.literal(true).optional(),
  acceptsPrelaunchCancellation: z.literal(true).optional(),
  runId: id,
  /** Optional telemetry, never authorization. A malformed carrier cannot prevent a run. */
  traceContext: z.unknown().transform(sanitizeTraceContext).optional(),
  issueId: id.nullable(),
  threadId: z.uuid().optional(),
  deviceId: id,
  repoId: id,
  /** One-shot owner-scoped settings from the claim; unknown data keeps discovery. */
  repo: deviceRepoSchema.optional().catch(undefined),
  /** Clone URL for local runs; hosted computer assignments keep their isolated workspace. */
  remoteUrl: z.string().min(1).max(4_000).optional(),
  /** Absent means origin/HEAD after fetch. */
  baseBranch: z.string().min(1).max(500).optional(),
  /** Frozen configuration, not a VM or a credential. Requires PROJECT_ENVIRONMENT_HEADER. */
  projectEnvironment: z.object({ id: z.uuid(), revision: z.number().int().positive(), fromSnapshot: z.literal(true).optional(), setup: setupRecipeSchema.optional(),
    startupRepositories: z.array(z.object({ key: z.string().max(1000), baseBranch: z.string().min(1).max(250).nullable() }).strict()).max(100).optional(),
  }).strict().optional(),
  expectedRepoRemote: z.string().max(2_000).optional(),
  harness: harnessSchema,
  prompt: z.string().max(100_000),
  /**
   * The model the harness's CLI is asked to run, from the per-harness
   * preference of the person this run works for (ADR 0060). Absent: the
   * CLI's own default. A daemon that does not know the field ignores it
   * (zod strips unknown keys), so this needs no version gate.
   */
  model: modelNameSchema.optional(),
  /** Frozen Profile effort, passed to the native harness unchanged. */
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  /** Server-verified serving speed tier (fast / ultrafast), passed to the native harness. */
  serviceTier: z.enum(['fast', 'ultrafast']).optional(),
  /** Owner-bound subscription selection; the optional lease below is prepared once at claim. */
  subscriptionBinding: z.object({
    bindingId: z.uuid(), ownerId: z.string().min(1).max(128), workspaceId: z.uuid(),
    consumerId: z.uuid(), route: z.enum(['codex_cli', 'claude_code_cli']),
  }).strict().optional(),
  /** Access credential for the selected subscription. Kept in memory, never journaled. */
  subscriptionLease: nativeLeaseSchema.optional(),
  subscriptionContext: nativeBrokerContextSchema.optional(),
  /**
   * The run's own API key, opened for this claim only. Never with
   * `subscriptionBinding`. The daemon keeps it in memory and hands it only
   * to the run's Agent process or container; it is never journaled.
   */
  modelCredential: runModelCredentialSchema.optional(),
  /** Local host authority comes only from the server's owner-bound Bot run. */
  localComputer: z.object({
    botId: z.uuid(), ownerId: z.string().min(1).max(128), workspaceId: z.uuid(),
    /** Compat: released daemons still require the field; new code ignores it. */
    policyVersion: z.number().int().nonnegative().max(2147483647).optional(),
    /** Always `allow`: the run uses the computer without asking anyone (ADR
     * 2026-11-27-1615, 2026-11-27-1720). A workspace or device that blocks
     * computer use sends no grant at all. An older server's `ask` never waited
     * for a person and reads as allow; released daemons still accept both. */
    permission: z.enum(['allow', 'ask']).transform((): 'allow' => 'allow'),
  }).strict().optional(),
  /** Trusted server assignment; the model cannot choose a Bot or display. */
  computer: z.object({
    botId: z.uuid(), ownerId: z.string().min(1).max(128),
    display: z.string().regex(/^:[1-9][0-9]{0,2}$/),
    /** Compat: released daemons still require the field; new code ignores it. */
    policyVersion: z.number().int().nonnegative().max(2147483647).optional(),
  }).strict().optional(),
  /**
   * 4e3: the task's explicit user variables (workspace + matching repository secrets/env, NAME -> value).
   * Cloud workers only. Passed into the task container through its own channel, never into the worker's
   * env, and never written to the run journal.
   */
  taskEnv: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(65_536)).optional(),
  /**
   * Names in `taskEnv` that are secrets (kind 'secret'; env vars are not listed). The daemon masks
   * their values (raw + standard base64) in run output before anything is uploaded; the server
   * masks again. Older daemons strip this field and rely on server-side masking only.
   */
  taskSecretNames: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)).max(500).optional(),
  /** Third-party HTTP capabilities. Never persisted in the daemon journal. */
  taskSecrets: taskSecretAccessSchema.optional(),
  /** Mock harness only: fixture name under `packages/daemon/fixtures`. */
  fixture: z.string().max(200).optional(),
  /**
   * The issue's branch (default `mikka/<team>-<number>`, ADR 0024): every run of
   * the issue pushes its verified commit here, so one pull request follows
   * the issue across fix rounds. A run that starts a new worktree builds on
   * this branch from the remote when it exists. Without it the daemon
   * pushes the run's own branch.
   */
  pushBranch: z.string().min(1).max(250).optional(),
  /** Run by the daemon in the worktree after the agent submits. */
  verifyCommand: z.string().max(2_000).optional(),
  /** Host-owned Factory check mode; the model cannot grant a check or skip verification. */
  factoryCheck: z.object({ stage: z.enum(['review', 'verify']), inferCommand: z.boolean(), reportOnly: z.boolean() }).strict().optional(),
  factoryExecuteKind: z.enum(['repository', 'report', 'deliverable']).optional(),
  /** Run lease in the database: it lasts as long as the device session that claimed the run. */
  leaseExpiresAt: isoTime.optional(),
  /**
   * The Mikka MCP server for the agent inside this run: `report`, `ask` and
   * `blocked` reach the person's Coordinator. Send `token` as a bearer token;
   * it stops working when the run ends. Absent: the server could not issue
   * one, and the run goes ahead without it.
   */
  mcp: z.object({
    url: z.url(), token: z.string().min(1).max(200), mailbox: z.literal(true).optional(),
    decisionCatalogue: runDecisionCatalogueSchema.optional(),
    mailboxCatalogue: mailboxCatalogueSchema.optional(),
    /** Apps (Composio toolkits) this run may use through the Mikka server, one MCP entry each. */
    apps: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(64).optional(),
    /** User/Workspace MCP configuration; credentials are deliberately readable by this task. */
    servers: z.array(taskMcpServerSchema).max(64).optional(),
  }).optional(),
  /**
   * The run owner's own GitHub credential for git and gh, prepared once at
   * claim. `endpoint` refreshes it only near its natural expiry. Older
   * servers omit the token; the daemon obtains it once during preparation.
   * `repository` is this run's; `branch` is the task's delivery branch.
   */
  github: z.object({
    endpoint: z.url(), repository: z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/),
    branch: taskBranchSchema.optional(),
    subscribePr: z.boolean().optional(),
    draft: z.boolean().optional(),
    token: runGitHubCredentialSchema.shape.token.optional(),
    expiresAt: runGitHubCredentialSchema.shape.expiresAt.optional(),
  }).strict().refine(value => Boolean(value.token) === (value.expiresAt !== undefined), { message: 'A prepared GitHub token includes its natural expiry', path: ['expiresAt'] }).optional(),
  /** Question continuation must not silently open a different session. */
  /**
   * What the orchestrator dispatched this run for (ADR 0023). `plan` writes a
   * spec and proposes a split instead of changing code (ADR ORV-205).
   */
  kind: z.enum(RUN_KINDS).optional(),
  /**
   * The earlier run this one continues (continue, fix, answer, a person's
   * message): the daemon works on in that run's worktree, on this run's
   * branch, so nothing the earlier run left uncommitted is lost.
   */
  continuesRunId: id.optional(),
  /** A same-device retry with no usable snapshot must reuse its real worktree. */
  requireWorktreeContinuation: z.literal(true).optional(),
  freshEnvironmentCheckout: z.literal(true).optional(),
  /**
   * The latest checkpoint of the attempt this run takes over after its
   * machine went offline. Used only for a new worktree (another machine, or
   * the earlier worktree is gone): it starts at `baseCommit` (the base
   * commit with the patch applied. Missing or unusable recovery data blocks
   * the attempt rather than silently starting again from the base branch.
   */
  resumeFrom: runCheckpointSchema.optional(),
  /**
   * The harness session to continue. A daemon that cannot resume starts a
   * new session with `prompt`, which always carries the full brief.
   */
  resumeSessionId: z.string().max(500).optional(),
  requireSessionResume: z.boolean().optional(),
  preserveQuestionWorktree: z.boolean().optional(),
  questionId: z.uuid().optional(),
  /**
   * What this run adds on top of the brief (a person's message, an answer,
   * a fix request). A resumed session gets only this as its next message;
   * a new session gets `prompt`, which already includes it.
   */
  followUp: z.string().max(100_000).optional(),
  /** Optional control directive for `followUp` (compact, allowed slash command, or literal client_composed). */
  followUpControl: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('compact'), instructions: z.string().max(10_000).optional() }).strict(),
    z.object({ kind: z.literal('plan'), task: z.string().trim().min(1).max(10_000) }).strict(),
    z.object({ kind: z.literal('slash'), name: z.string().trim().min(1).max(160), args: z.string().max(10_000).optional() }).strict(),
    z.object({ kind: z.literal('client_composed') }).strict(),
  ]).optional(),
  /** Goal authority belongs to this assignment, including across device handoffs. */
  codexGoal: codexGoalBindingSchema.optional(),
  /**
   * The workspace's agent permissions and network allow-list (ADR 0028).
   * Absent from an older server: the daemon applies the ADR 0009 defaults.
   */
  policy: runPolicySchema.optional(),
  /** Trusted server revision for the exact run policy; older servers omit it. */
  policyRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Only a trusted server context can make a snapshot required. */
  policySnapshotRequired: z.boolean().optional(),
  policySnapshot: signedPolicySnapshotSchema.optional(),
  /**
   * The skills mounted on this run's agent and still enabled, resolved at
   * claim time the way `policy` is. The daemon inlines them into the agent's
   * brief and writes them under the run's directory. Absent from an older
   * server: the run simply has none.
   */
  skills: z.array(runSkillSchema).max(MAX_SKILLS_PER_RUN).optional(),
  /** Server-minted assignment provenance; does not grant any policy permission. */
  skillReceipt: skillAssignmentReceiptSchema.optional(),
  /**
   * The frozen Profile's selected capabilities, with the exact pinned bodies
   * the `load_skill` Mikka tool serves. Only metadata enters the brief. Absent
   * from an older server: the run has no Profile Skills.
   */
  profileSkills: z.array(profileRunSkillSchema).max(MAX_PROFILE_SKILLS_PER_RUN).optional(),
  /**
   * Repository Skill names declared by the Profile. The daemon pins them from
   * its own authorized checkout; the server never reads a repository here.
   */
  repositorySkills: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)).max(MAX_PROFILE_SKILLS_PER_RUN).optional(),
  /** Frozen by the server benchmark ledger; never extracted from model output. */
  benchmark: runBenchmarkContext.optional(),
  /** Resolved personal/workspace Git commit author & committer identity (#3110). */
  gitIdentity: runGitIdentitySchema.optional(),
}).refine(value => !(value.modelCredential && value.subscriptionBinding && !value.subscriptionContext), { message: "A run has one model credential", path: ["modelCredential"] })
  .refine(value => !value.subscriptionContext || Boolean(value.subscriptionBinding && !value.subscriptionLease &&
    value.subscriptionBinding.route === value.subscriptionContext.route &&
    (value.harness === 'codex' ? value.subscriptionContext.route === 'codex_cli' && isSubscriptionGatewayCredential(value.modelCredential, 'openai')
      : value.harness === 'claude_code' && value.subscriptionContext.route === 'claude_code_cli' && isSubscriptionGatewayCredential(value.modelCredential, 'anthropic'))),
  { message: 'A subscription context requires its binding and model gateway credential', path: ['subscriptionContext'] })
  .refine(value => !value.subscriptionLease || Boolean(value.subscriptionBinding && value.subscriptionBinding.route === value.subscriptionLease.route &&
    (value.harness === 'codex' ? value.subscriptionLease.route === 'codex_cli' : value.harness === 'claude_code' && value.subscriptionLease.route === 'claude_code_cli')),
  { message: 'A subscription lease belongs to the selected harness and binding', path: ['subscriptionLease'] })
  .refine(value => !value.codexGoal || (value.codexGoal.runId === value.runId && value.harness === 'codex'
    && !value.followUpControl && !value.requireSessionResume && !value.factoryCheck),
  { message: 'A Codex Goal requires its own assignment', path: ['codexGoal'] })
  .refine(value => value.issueId !== null || Boolean(value.threadId),
    { message: 'A task-free assignment requires a thread', path: ['threadId'] })
  .refine(value => !value.acceptsPrelaunchCancellation || value.issueId === null,
    { message: 'Pre-launch cancellation evidence is standalone only', path: ['acceptsPrelaunchCancellation'] })
  .refine(value => value.issueId !== null || value.harness === 'mock' || Boolean(value.model && value.model !== 'auto'),
    { message: 'A standalone CLI requires a frozen model', path: ['model'] })
  .refine(value => value.issueId !== null || value.harness === 'mock' ||
    (value.harness === 'codex' && isSubscriptionGatewayCredential(value.modelCredential, 'openai')) ||
    (value.harness === 'claude_code' && isSubscriptionGatewayCredential(value.modelCredential, 'anthropic')),
  { message: 'A standalone CLI requires its matching gateway credential', path: ['modelCredential'] })
  .refine(value => value.issueId !== null || (
    (((!value.kind || value.kind === 'implement') && !value.factoryCheck) ||
      (value.kind === 'acceptance' && value.factoryCheck?.stage === 'review' &&
       value.factoryCheck.reportOnly === true && !value.factoryCheck.inferCommand &&
       value.policy?.readOnly === true && !!value.remoteUrl && /^[a-f0-9]{40}$/.test(value.baseBranch ?? '') &&
       !value.verifyCommand && !value.continuesRunId && !value.resumeSessionId && !value.resumeFrom &&
       !value.requireWorktreeContinuation)) && !value.pushBranch && !value.github?.branch &&
    value.github?.subscribePr === undefined && value.github?.draft === undefined &&
    !value.computer && !value.localComputer && !value.portableTaskWorkspace &&
    !value.factoryExecuteKind && !value.questionId &&
    !value.requireSessionResume && !value.preserveQuestionWorktree && !value.benchmark && !value.skillReceipt
  ), { message: 'A standalone thread cannot receive task delivery authority', path: ['issueId'] })
  .refine(value => value.issueId !== null || Boolean(value.remoteUrl) ||
    (!value.repo && !value.github && !value.baseBranch && value.expectedRepoRemote === undefined),
  { message: 'An empty thread workspace cannot name checkout settings', path: ['remoteUrl'] })
  .refine(value => value.issueId !== null || (value.continuesRunId !== value.runId &&
    (!(value.resumeSessionId !== undefined || value.requireWorktreeContinuation || value.resumeFrom) || Boolean(value.continuesRunId))),
  { message: 'A thread continuation requires a distinct source', path: ['continuesRunId'] })
  .refine(value => value.issueId !== null || !value.subscriptionBinding || Boolean(value.subscriptionContext &&
    value.subscriptionContext.modelId === value.model),
  { message: 'A standalone subscription requires a bound model', path: ['subscriptionContext'] })
export type RunAssignment = z.infer<typeof runAssignmentSchema>

/**
 * Daemon-local run states (`RUN_STATES` in ./daemon) as sent in a patch.
 * The server only takes non-terminal states from patches; a run's end is
 * recorded by `POST /v1/runs/:runId/complete`.
 */
export const runPatchSchema = z.object({
  state: z.enum([
    "queued",
    "preparing",
    "running",
    "waiting_input",
    "finishing",
    "succeeded",
    "stopped",
    "failed",
    "cancelled",
  ]),
  sessionId: z.string().max(500).nullable().optional(),
  worktree: z.string().max(4_000).nullable().optional(),
  error: z.string().max(10_000).nullable().optional(),
  /** An observation-only patch never transitions the run state. */
  observedModel: z.string().trim().min(1).max(500).optional(),
  /** Set on every terminal state. */
  stopReason: runStopReason.optional(),
}).refine(patch => patch.observedModel === undefined || Boolean(patch.sessionId && patch.state === "running"),
  { message: "A model observation requires the running session", path: ["observedModel"] })
export type RunPatch = z.infer<typeof runPatchSchema>

/**
 * `POST /v1/runs/:runId/events`: a batch of the run's AI SDK
 * `UIMessageChunk`s, appended in order. `fromSeq` is the daemon's producer
 * sequence of the first chunk (1-based, per run), so a batch re-sent after
 * a lost response is applied once.
 */
export const RUN_EVENT_BATCH_MAX_CHUNKS = 1_000

export const runEventBatchSchema = z.object({
  fromSeq: z.number().int().min(1),
  chunks: z
    .array(z.looseObject({ type: z.string() }))
    .min(1)
    .max(RUN_EVENT_BATCH_MAX_CHUNKS),
})
export type RunEventBatchInput = z.infer<typeof runEventBatchSchema>

export const runEventsAccepted = z.object({
  /** Producer seq of the last chunk the server holds for this run. */
  offset: z.string(),
})

// --- Commands for running agents (ADR 0018) --------------------------------

/** Longest a `GET .../commands` long-poll is held open. */
export const COMMANDS_MAX_WAIT_SECONDS = 25

/**
 * Runs the daemon is already acting on (a stop in progress): their commands
 * are left out of the answer, so the long-poll waits for new ones instead of
 * repeating them. Comma-separated run ids, at most `COMMANDS_MAX_SKIP`.
 */
export const COMMANDS_SKIP_PARAM = "skip"
export const COMMANDS_MAX_SKIP = 100
/**
 * The newest daemon release this daemon already knows of (its own version
 * when none). Sending it says the daemon reads `daemonVersions` and
 * `deviceCommands` from this answer: the long-poll then ends as soon as the
 * server knows a newer release, or has a device command outside
 * `COMMANDS_SKIP_DEVICE_COMMANDS_PARAM`.
 */
export const COMMANDS_DAEMON_LATEST_PARAM = "daemonLatest"
/** Device commands the daemon already holds (comma-separated ids), so a held update does not end every poll. */
export const COMMANDS_SKIP_DEVICE_COMMANDS_PARAM = "skipDeviceCommands"
export const COMMANDS_MAX_SKIP_DEVICE_COMMANDS = 10

/**
 * Something a person asked of a run on this device. `input` is a message a
 * person sent in the run's chat (a `message` row, delivered at least once
 * until acked); `stop` repeats until the run has ended.
 */
/** Older daemons reject unknown command kinds; advertise this extension. */
export const ACTIVE_TURN_STEER_HEADER = 'x-mikka-active-turn-steer'
export const MAILBOX_NOTICE_HEADER = 'x-mikka-mailbox-notices'
/** Advertises support for `compact` commands and `clientComposed` / `slashCommand` input flags (#3333). */
export const RUN_CONTROL_COMMANDS_HEADER = 'x-mikka-run-control-commands'

const slashCommandRefSchema = z.object({
  name: z.string().trim().min(1).max(160),
  args: z.string().max(10_000).optional(),
})

export const runCommandSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("input"),
    runId: id,
    messageId: z.uuid(),
    text: z.string().min(1).max(100_000),
    /** Deliver text literally with no slash-command dispatch (`client_composed: true` on Claude SDK). */
    clientComposed: z.literal(true).optional(),
    /** Execute an allowed harness slash command directly without Mikka JSON source wrapper. */
    slashCommand: slashCommandRefSchema.optional(),
  }),
  z.object({ kind: z.literal("steer"), runId: id, messageId: z.uuid(), text: z.string().min(1).max(100_000) }),
  z.object({
    kind: z.literal("compact"),
    runId: id,
    messageId: z.uuid(),
    instructions: z.string().max(10_000).optional(),
  }),
  z.object({ kind: z.literal("stop"), runId: id }),
  z.object({ kind: z.literal('pause_goal'), runId: id, goalId: z.uuid() }),
  // A host notification carries addresses only; peer content remains behind
  // the authenticated mailbox read and retains its original provenance.
  z.object({ kind: z.literal('mailbox_notice'), runId: id, messageIds: z.array(z.uuid()).min(1).max(50) }),
])
export type RunCommand = z.infer<typeof runCommandSchema>

/**
 * `GET /v1/devices/:deviceId/commands?wait=<seconds>&skip=<run ids>`:
 * pending commands for runs pinned to this device, except the skipped runs. Answers at once when some are pending,
 * otherwise holds the request up to `wait` seconds (long-poll) and answers
 * with whatever arrived, possibly nothing.
 */
export const runCommandsResponse = z.object({
  commands: z.array(runCommandSchema).max(500),
  /** Owner-scoped reads, delivered only to a daemon advertising protocol v1. */
  workspaceRequests: z.array(workspaceReadCommand).max(4).optional(),
  /**
   * Runs queued for this device (outside `skip`), so it claims them as soon
   * as the gateway signals work.
   */
  queuedRuns: z.array(id).max(100).optional(),
  /** Only for a daemon that sent `COMMANDS_DAEMON_LATEST_PARAM`; a malformed value is dropped. */
  daemonVersions: daemonVersionsSchema.optional().catch(undefined),
  /** The oldest pending device command, so a person's update reaches the device now. */
  deviceCommands: z.array(deviceManagementCommand).max(1).optional().catch(undefined),
  mcpChecks: z.array(mcpDeviceCheckCommandSchema).max(1).optional(),
})
export type RunCommandsResponse = z.infer<typeof runCommandsResponse>

/** `POST /v1/devices/:deviceId/commands/ack`: inputs the agent now has. */
export const runCommandsAck = z.object({
  delivered: z.array(z.uuid()).max(500),
  refusedSteers: z.array(z.uuid()).max(500).optional(),
})
export type RunCommandsAck = z.infer<typeof runCommandsAck>

// --- Browsing a device's folders (ADR 0037) -----------------------------------
//
// Choosing a repository for a device means choosing a folder on THAT device,
// not on the screen the person is looking at. The app asks the server
// (`fsBrowse`, a user token), the server queues the request for the device,
// the daemon picks it up on its own long-poll (`fsRequests`), lists the folder
// and answers (`fsRespond`). Only folders are listed, never file contents.

export const FS_REQUESTS_MAX_WAIT_SECONDS = 25
/** How long `fsBrowse` waits for the device before answering 504. */
export const FS_BROWSE_TIMEOUT_MS = 10_000
export const FS_MAX_ENTRIES = 500

export const fsBrowseRequest = z.object({
  /** Absolute path on the device; omitted: the device's home folder. */
  path: z.string().trim().min(1).max(4_000).optional(),
  showHidden: z.boolean().optional(),
})
export type FsBrowseRequest = z.infer<typeof fsBrowseRequest>

/** What the daemon is asked: a browse request with the server's request id. */
export const fsPendingRequest = fsBrowseRequest.extend({ id: z.uuid() })
export type FsPendingRequest = z.infer<typeof fsPendingRequest>

export const fsRequestsResponse = z.object({
  requests: z.array(fsPendingRequest).max(50),
})
export type FsRequestsResponse = z.infer<typeof fsRequestsResponse>

export const fsEntry = z.object({
  name: z.string().max(1_000),
  path: z.string().max(4_000),
  /** The folder is the top level of a git repo (it has a `.git`). */
  isRepo: z.boolean(),
})
export type FsEntry = z.infer<typeof fsEntry>

export const fsListing = z.object({
  ok: z.literal(true),
  path: z.string().max(4_000),
  /** Null at the filesystem root. */
  parent: z.string().max(4_000).nullable(),
  home: z.string().max(4_000),
  /** `darwin`, `linux`, `win32`: for path separators and wording. */
  platform: z.string().max(50),
  entries: z.array(fsEntry).max(FS_MAX_ENTRIES),
  /** More folders existed than `FS_MAX_ENTRIES`. */
  truncated: z.boolean(),
  /**
   * The git repo `path` is in, if any: its top level and `origin` (or the
   * first remote). This is what `device.addRepo` should be given.
   */
  repo: z
    .object({
      path: z.string().max(4_000),
      remoteUrl: z.string().max(2_000).nullable(),
    })
    .nullable(),
})
export type FsListing = z.infer<typeof fsListing>

export const FS_ERROR_CODES = [
  "not_found",
  "not_a_directory",
  "denied",
  "failed",
] as const
export const fsFailure = z.object({
  ok: z.literal(false),
  code: z.enum(FS_ERROR_CODES),
  message: z.string().max(1_000),
})
export type FsFailure = z.infer<typeof fsFailure>

/** The daemon's answer, and `fsBrowse`'s 200 body. */
export const fsResult = z.discriminatedUnion("ok", [fsListing, fsFailure])
export type FsResult = z.infer<typeof fsResult>

export const FS_ROUTES = {
  /** App → server, user token, device owner only. */
  browse: "/v1/devices/:deviceId/fs/browse",
  /** Daemon → server, long-poll. */
  requests: "/v1/devices/:deviceId/fs/requests",
  /** Daemon → server. */
  respond: "/v1/devices/:deviceId/fs/requests/:requestId",
} as const

export const fsPaths = {
  browse: (deviceId: string) => `/v1/devices/${seg(deviceId)}/fs/browse`,
  requests: (deviceId: string, waitSeconds: number) =>
    `/v1/devices/${seg(deviceId)}/fs/requests?wait=${waitSeconds}`,
  respond: (deviceId: string, requestId: string) =>
    `/v1/devices/${seg(deviceId)}/fs/requests/${seg(requestId)}`,
}

// The sandboxed renderer receives only this preload surface. Main validates IPC inputs.
import { z } from "zod"

import type { QuotaSnapshotReport } from "./quota"

export const FLAVORS = ["prod", "dev"] as const
export type Flavor = (typeof FLAVORS)[number]

/** An in-app path such as `/issue/ORV-15`; never another origin. */
const appHref = z
  .string()
  .max(2048)
  .regex(/^\/(?!\/)/)

/**
 * The kinds that become a desktop system notification (interaction spec 8.3):
 * the ones where an agent is waiting on the person, a finished thread
 * (线程完成, on by default; Alex, 2026-10-31), someone @-mentioning the person
 * in a group chat, and a thread's pull request merging (as Capy's Mentioned you
 * and PR merged). Everything else stays in the inbox.
 */
export const DESKTOP_NOTIFICATION_KINDS = [
  "review",
  "awaiting",
  "failed",
  "finished",
  "mentioned",
  "merged",
] as const
export type DesktopNotificationKind =
  (typeof DESKTOP_NOTIFICATION_KINDS)[number]

/**
 * One system notification the renderer asks main to show (ADR 0056). Main
 * remembers `id`, so the same event never pops twice; `href` is the in-app
 * page opened on a click. The renderer is untrusted, so main re-validates.
 */
export const desktopNotification = z.object({
  /** The `notification` row id. */
  id: z.string().min(1).max(200),
  kind: z.enum(DESKTOP_NOTIFICATION_KINDS),
  /** `ORV-12 · 等你验收`; the issue number is always in it. */
  title: z.string().min(1).max(300),
  /** The issue title. */
  body: z.string().max(1_000),
  href: appHref,
})
export type DesktopNotification = z.infer<typeof desktopNotification>

/** Whether the OS shows Mikka's notifications, as main last saw it: 'unknown' until one was shown or refused. */
export const desktopNotificationAccess = z.enum(["granted", "denied", "unknown"])
export type DesktopNotificationAccess = z.infer<typeof desktopNotificationAccess>

/**
 * A command from the native application menu (as Capy's and Codex's menus): main sends it to the focused
 * window, so its accelerator (⌘W, ⌘T, ⇧⌘T, ⌘1–9 …) works while focus is in the composer or any text field.
 * `tab.select` 9 is the last tab, as in browsers.
 */
export const desktopMenuCommand = z.discriminatedUnion("type", [
  z.object({ type: z.enum([
    "tab.new", "tab.close", "tab.closeOthers", "tab.reopen", "tab.duplicate", "tab.copyUrl", "tab.next", "tab.previous",
    "history.back", "history.forward", "settings.open", "thread.new", "computer.add",
  ]) }),
  z.object({ type: z.literal("tab.select"), index: z.number().int().min(1).max(9) }),
])
export type DesktopMenuCommand = z.infer<typeof desktopMenuCommand>

/**
 * The tray / menu bar menu (decision C6, as Capy's and Codex's trays): how many threads wait for the person,
 * and the most recent threads. The renderer reads them; main only lists them. `threads: null` is still loading.
 */
export const desktopAppSettings = z.strictObject({
  startAtLogin: z.boolean(), menuBarIcon: z.boolean(), preventSleep: z.boolean(),
})
export type DesktopAppSettings = z.infer<typeof desktopAppSettings>
export type DesktopAppSettingsView = DesktopAppSettings & { loginSupported: boolean }
export const desktopTrayState = z.object({
  signedIn: z.boolean(),
  activeRuns: z.number().int().nonnegative().optional(),
  waiting: z.number().int().min(0).max(9_999),
  threads: z.array(z.object({ title: z.string().max(300), href: appHref })).max(5).nullable(),
  hasMore: z.boolean(),
})
export type DesktopTrayState = z.infer<typeof desktopTrayState>

/** The Dock badge: the inbox's unread pending count; 0 hides it. */
export const desktopBadgeCount = z.number().int().min(0).max(9_999)

/**
 * This computer's daemon as the app sees it (Settings › 我的设备). Never
 * the device credential: main signs the daemon in and keeps that to itself.
 */
export const localDevice = z.object({
  /** Whether the daemon on this computer answers. */
  status: z.enum(["online", "connecting", "offline"]),
  /** The device row this daemon registered, once it has. */
  deviceId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  /** The daemon holds a device credential. */
  signedIn: z.boolean(),
  /** The daemon's link to the server; null while the daemon is offline. */
  server: z.enum(["online", "offline", "unregistered"]).nullable(),
})
export type LocalDevice = z.infer<typeof localDevice>

/** A folder the person picked to allow-list, checked to be a git repo. */
export const pickedRepo = z.object({
  /** The repo's top level (a subfolder pick resolves to it). */
  path: z.string().min(1).max(4_000),
  name: z.string().max(500),
  /** `origin` (or the first remote), null when the repo has none. */
  remoteUrl: z.string().max(2_000).nullable(),
})
export type PickedRepo = z.infer<typeof pickedRepo>

export const pickRepoResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("picked"), repo: pickedRepo }),
  z.object({ status: z.literal("cancelled") }),
  z.object({ status: z.literal("not_a_repo"), path: z.string() }),
])
export type PickRepoResult = z.infer<typeof pickRepoResult>

/**
 * What this computer's official CLIs are signed in with (as other desktop
 * agent apps read it): `claude auth status --json`, `codex login status`, and
 * read-only `--version` presence checks for other official local CLIs. Only
 * status, transport kind, short binary name, and optional plan label leave
 * main — never a credential, token, file path, or account id.
 */
export const agentLoginKind = z.enum(["missing", "signed-out", "api-key", "subscription", "unknown"])
export const agentLogin = z.object({ login: agentLoginKind, plan: z.string().max(60).nullable() })
export const LOCAL_AGENT_IDS = [
  "claude_code",
  "codex",
  "antigravity",
  "grok",
  "grok_build",
  "opencode",
  "github_copilot",
  "qwen_code",
  "devin",
  "cline",
  "kiro_cli",
  "auggie",
  "hermes",
  "openclaw",
  "fx",
  "dsh",
  "amp",
  "qoder_cli",
  "zcode",
  "droid",
  "omp",
  "muse_code",
] as const
export type LocalAgentId = (typeof LOCAL_AGENT_IDS)[number]
export const localAgentTransport = z.enum(["sdk", "rpc", "acp", "stream-json"])
export type LocalAgentTransport = z.infer<typeof localAgentTransport>
export const localAgentStatusKind = z.enum(["ready", "installed", "signed-out", "missing", "unknown"])
export type LocalAgentStatusKind = z.infer<typeof localAgentStatusKind>
export const localAgentProbe = z.object({
  id: z.enum(LOCAL_AGENT_IDS),
  status: localAgentStatusKind,
  transport: localAgentTransport,
  command: z.string().max(64).nullable(),
  plan: z.string().max(60).nullable(),
})
export type LocalAgentProbe = z.infer<typeof localAgentProbe>
export const agentLogins = z.object({
  claudeCode: agentLogin,
  codex: agentLogin,
  localAgents: z.array(localAgentProbe).optional(),
})
export type AgentLogin = z.infer<typeof agentLogin>
export type AgentLogins = z.infer<typeof agentLogins>

/** The `target` of an install on this computer (添加这台电脑) rather than over SSH. */
export const LOCAL_TARGET = "this-computer"
/** The `target` while 重新连接 restarts this computer's daemon. */
export const LOCAL_RECONNECT = "this-computer-reconnect"

export interface SshInstallState {
  id: string; target: string; step: 'login' | 'check' | 'install' | 'service' | 'connect'
  status: 'fingerprint' | 'running' | 'online' | 'failed'; deviceId?: string; fingerprint?: string; keyType?: string; reason?: string; retryable?: boolean
  /** Stable failure details; the full redacted process output stays in a local private log. */
  error?: {
    code: 'installer_failed'
    cause: 'node_required' | 'unsupported_os' | 'npm_permission' | 'npm_cache_permission' | 'cancelled' | 'timeout' | 'service_failed' | 'connection_failed' | 'command_failed'
    remedy: 'install_node_22' | 'use_supported_os' | 'check_user_directory' | 'retry' | 'retry_service' | 'retry_connection' | 'view_log'
    logPath?: string
  }
}

/** Main reads this through the authenticated browser session, never IPC input. */
export const localDeviceAccount = z.object({
  ownerId: z.string().min(1).max(200),
  deviceIds: z.array(z.string().min(1).max(128)).max(10_000),
})
export type LocalDeviceAccount = z.infer<typeof localDeviceAccount>

export interface MikkaBridge {
  /** Present only in the bundled desktop, never includes a token API. */
  bundled?: import('./bundled').BundledBridge
  ssh?: {
    onChange(listener: (state: SshInstallState) => void): () => void
    hosts(): Promise<{ alias: string; user: string; hostName: string; port: number }[]>
    begin(target: string): Promise<SshInstallState | null>
    cancel(id: string): Promise<SshInstallState | null>
    accept(id: string): Promise<SshInstallState | null>
    state(): Promise<SshInstallState | null>
    /** 添加这台电脑: installs, starts and signs in the daemon on this computer. Absent on older desktops. */
    local?(): Promise<SshInstallState | null>
    /** 重新连接 for this computer: restarts its daemon and waits until it is online. */
    restartLocal?(): Promise<SshInstallState | null>
    /**
     * After sign-in, main decides whether this computer belongs to the current
     * account and handles installation or repair. Progress arrives through onChange.
     */
    autoLocal?(): Promise<SshInstallState | null>
  }

  app: {
    /** App version from `apps/desktop/package.json`. */
    version: string
    flavor: Flavor
    /** `electron` inside the desktop app, `browser` under `dev:ui`. */
    runtime: "electron" | "browser"
    /** API server origin (relay, REST). */
    serverUrl: string
    /** zero-cache origin. */
    zeroUrl: string
    /**
     * Opens an app-origin URL in the system browser. Used for OAuth, which
     * must not run in an embedded Electron window. Main rejects other origins.
     */
    openExternal(url: string): Promise<void>
    /** Start a one-shot loopback listener and return its callback URL. */
    prepareAuth(state: string): Promise<string>
    /** Absent on older desktop builds. Opens the sign-in page and returns its callback URL. */
    claudeCallback?(authorizationUrl: string): Promise<string | null>
    /**
     * Absent on older desktop builds. A one-shot loopback (http://127.0.0.1:<port>/return)
     * for a link the app finishes in the system browser, such as Plugins → GitHub.
     */
    prepareReturn?(state: string): Promise<string>
    /** Called with that link's state and result when the browser comes back; returns an unsubscribe. */
    onReturn?(listener: (event: { state: string; result: 'connected' | 'failed' | 'cancelled' }) => void): () => void
    /**
     * The version of an update already downloaded in the background, or null.
     * Only a downloaded update is surfaced. Absent on older desktop builds.
     */
    updateReady?(): Promise<string | null>
    /** Called once an update finishes downloading; returns an unsubscribe. */
    onUpdateReady?(listener: (version: string) => void): () => void
    /** Quits and installs the downloaded update. */
    installUpdate?(): Promise<void>
    /**
     * The server requires a newer desktop than this one (/api/version's
     * minDesktopVersion). Main reads the server itself and, when it agrees,
     * installs the update before the person can go on.
     */
    requireUpdate?(): Promise<void>
    /** Called with each native menu command for this window; returns an unsubscribe. Absent on older desktop builds. */
    onMenuCommand?(listener: (command: DesktopMenuCommand) => void): () => void
  }
  /**
   * Desktop system notifications and the macOS Dock badge (ADR 0056). Only
   * main shows notifications; the renderer just reports the events it sees
   * in the inbox. No-ops in the browser shim.
   */
  notifications: {
    /** Shows one system notification; main shows each `id` at most once. */
    show(notification: DesktopNotification): Promise<void>
    /** Sets the Dock badge; `0` hides it. */
    setBadge(count: number): Promise<void>
    /** Called when a notification is clicked; returns an unsubscribe. */
    onClick(listener: (href: string) => void): () => void
    /**
     * Subscribes the caller as the listener and returns a click that arrived
     * first (the window was closed, so main kept it); null when there is
     * none. A click is handed over at most once.
     */
    consumePendingClick(): Promise<string | null>
    /** Whether the OS shows Mikka's notifications, as far as main has seen. Absent on older desktop builds. */
    access?(): Promise<DesktopNotificationAccess>
    /** Called when that access changes; returns an unsubscribe. */
    onAccessChange?(listener: (access: DesktopNotificationAccess) => void): () => void
    /** Opens the system's notification settings for Mikka. */
    openSystemSettings?(): Promise<void>
  }
  /** The tray / menu bar menu. Absent on older desktop builds and in the browser. */
  appSettings?: {
    read(): Promise<DesktopAppSettingsView>
    write(patch: Partial<DesktopAppSettings>): Promise<DesktopAppSettingsView>
  }
  tray?: {
    update(state: DesktopTrayState): Promise<void>
  }
  /**
   * This computer as a device (ADR 0026). Main signs the daemon in with the
   * person's session; the renderer only learns the outcome.
   */
  device: {
    status(): Promise<LocalDevice>
    /** Native folder picker; main checks the folder is in a git repo. */
    pickRepo(): Promise<PickRepoResult>
    /** Claude Code / Codex sign-in on this computer and the plan, for 已检测到. Optional on older shells. */
    agentLogins?(): Promise<AgentLogins>
  }
  /** Subscription numbers from the local daemon. Never a vendor credential. */
  quota: {
    get(): Promise<QuotaSnapshotReport>
  }
  /** Deliverable previews, isolated from the app (see `./preview`). */
  preview: {
    /** Hands an HTML page to main; returns the URL to load in the iframe. */
    html(html: string): Promise<string>
  }
}
export type { BundledBridge, BundledSession, BundledSignIn, BundledLiveEvent, LivePrepareResult, BundledViewerInput, BundledViewerEvent, BundledViewerResult, BundledServer, BundledServerState, BundledServerProbe, BundledTelemetryState } from './bundled'

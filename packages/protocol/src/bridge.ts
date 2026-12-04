// The preload bridge (`window.mikka`): the only surface the sandboxed
// renderer has into the Electron main process. The preload script and the
// browser shim used by `dev:ui` both implement `MikkaBridge`, so they are
// type-checked against the same contract. Main validates every payload with
// the schemas below because the renderer is untrusted.
import { z } from "zod"

import type { QuotaSnapshotReport } from "./quota"
import { authProvider, sessionUser, type AccessToken } from "./auth"

export const FLAVORS = ["prod", "dev"] as const
export type Flavor = (typeof FLAVORS)[number]

export const LANGUAGES = ["zh-CN", "en"] as const
export type Language = (typeof LANGUAGES)[number]

export const languagePreference = z.enum(["system", ...LANGUAGES])
export type LanguagePreference = z.infer<typeof languagePreference>

export const themePreference = z.enum(["system", "light", "dark"])
export type ThemePreference = z.infer<typeof themePreference>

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

/** One titlebar tab: its own back/forward entries and where it is in them. */
export const savedTab = z.object({
  entries: z.array(appHref).min(1).max(50),
  index: z.number().int().min(0).max(49),
})
export type SavedTab = z.infer<typeof savedTab>

/** The titlebar tabs, restored on the next start. */
export const savedTabs = z.object({
  items: z.array(savedTab).max(50),
  active: z.number().int().min(0).max(49),
})
export type SavedTabs = z.infer<typeof savedTabs>

export const firstDayOfWeekPreference = z.enum(["monday", "sunday", "saturday"])
export type FirstDayOfWeekPreference = z.infer<typeof firstDayOfWeekPreference>

/** Which key press sends a comment; ⌘/Ctrl+Enter or Enter alone. */
export const commentSubmitKeyPreference = z.enum(["mod+enter", "enter"])
export type CommentSubmitKeyPreference = z.infer<
  typeof commentSubmitKeyPreference
>

export const settingsSchema = z.object({
  language: languagePreference,
  theme: themePreference,
  /** Sidebar expanded (true) or collapsed offcanvas (false); ⌘B and `[`. */
  sidebarOpen: z.boolean(),
  /** Titlebar tabs; empty until the app has saved them once. */
  tabs: savedTabs,
  /** Send anonymous usage events (ADR 0033); off by choice in Settings. */
  telemetry: z.boolean(),
  /** Which day a week starts on in date pickers. */
  firstDayOfWeek: firstDayOfWeekPreference,
  /** Which key press sends a comment. */
  commentSubmitKey: commentSubmitKeyPreference,
})
export type Settings = z.infer<typeof settingsSchema>
export type SettingsKey = keyof Settings

export const DEFAULT_SETTINGS: Settings = {
  language: "system",
  theme: "system",
  sidebarOpen: true,
  tabs: { items: [], active: 0 },
  telemetry: true,
  firstDayOfWeek: "monday",
  commentSubmitKey: "mod+enter",
}

/**
 * Every settings key, for validating a `settings.set` from the renderer.
 * Derived from DEFAULT_SETTINGS so a new key cannot be added to the schema
 * and forgotten here.
 */
const SETTINGS_KEYS = Object.keys(DEFAULT_SETTINGS) as [
  SettingsKey,
  ...SettingsKey[],
]

/** Validates one `settings.set` call coming from the renderer. */
export function parseSettingsUpdate<K extends SettingsKey>(
  key: unknown,
  value: unknown
): { key: K; value: Settings[K] } {
  const name = z.enum(SETTINGS_KEYS).parse(key) as K
  const parsed = settingsSchema.shape[name].parse(value) as Settings[K]
  return { key: name, value: parsed }
}

/** Reads a stored settings object, falling back to defaults per field. */
export function parseStoredSettings(raw: unknown): Settings {
  const input = typeof raw === "object" && raw !== null ? raw : {}
  const result = { ...DEFAULT_SETTINGS }
  for (const key of Object.keys(DEFAULT_SETTINGS) as SettingsKey[]) {
    const parsed = settingsSchema.shape[key].safeParse(
      (input as Record<string, unknown>)[key]
    )
    if (parsed.success) Object.assign(result, { [key]: parsed.data })
  }
  return result
}

/** What the renderer may know about the session; never the session token. */
export const authState = z.discriminatedUnion("status", [
  z.object({ status: z.literal("signed_out") }),
  z.object({ status: z.literal("signing_in"), provider: authProvider }),
  z.object({ status: z.literal("signed_in"), user: sessionUser }),
  z.object({
    status: z.literal("update_required"),
    minVersion: z.string(),
  }),
  z.object({ status: z.literal("error"), code: z.string() }),
])
export type AuthState = z.infer<typeof authState>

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

/** Which workspace the daemon should serve; main signs it in for that one. */
export const deviceLinkRequest = z.object({ workspaceId: z.uuid() })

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

/** A local repository action never accepts an executable, command line or arguments from the renderer. */
export const repoEditor = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
  name: z.string().min(1).max(100),
})
export type RepoEditor = z.infer<typeof repoEditor>

export const repoActionResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok") }),
  z.object({ status: z.literal("invalid_input") }),
  z.object({ status: z.literal("invalid_path") }),
  z.object({ status: z.literal("not_a_repo") }),
  z.object({ status: z.literal("unavailable") }),
  z.object({ status: z.literal("failed") }),
])
export type RepoActionResult = z.infer<typeof repoActionResult>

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

/**
 * Metadata for a local Claude Code or Codex session file discovered in the
 * official CLI's own history directory. `sourceId` is an opaque hash of the
 * canonical file path; the raw path never crosses IPC. Read/import is offline
 * only: Mikka never writes to the other agent's directory.
 */
export const agentHistoryProvider = z.enum(["claude_code", "codex"])
export type AgentHistoryProvider = z.infer<typeof agentHistoryProvider>
export const agentHistoryEntry = z.object({
  sourceId: z.string().regex(/^[a-f0-9]{64}$/),
  provider: agentHistoryProvider,
  sessionId: z.string().min(1).max(200),
  title: z.string().max(200).nullable(),
  projectPath: z.string().max(1000).nullable(),
  createdAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime().nullable(),
  messageCount: z.number().int().min(0).max(10000),
})
export type AgentHistoryEntry = z.infer<typeof agentHistoryEntry>
export const agentHistoryMessage = z.object({
  role: z.enum(["user", "assistant", "tool"]),
  text: z.string().max(20000),
  at: z.iso.datetime().nullable(),
  toolName: z.string().max(120).nullable().optional(),
  toolCallId: z.string().max(200).optional(),
  toolOutput: z.boolean().optional(),
  toolError: z.boolean().optional(),
})
export type AgentHistoryMessage = z.infer<typeof agentHistoryMessage>
export const agentHistoryTranscript = agentHistoryEntry.extend({
  messages: z.array(agentHistoryMessage).max(1000),
  truncated: z.boolean(),
})
export type AgentHistoryTranscript = z.infer<typeof agentHistoryTranscript>
export const agentHistoryReadResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), transcript: agentHistoryTranscript }),
  z.object({ status: z.literal("invalid_input") }),
  z.object({ status: z.literal("not_found") }),
  z.object({ status: z.literal("unreadable") }),
])
export type AgentHistoryReadResult = z.infer<typeof agentHistoryReadResult>
export const agentHistoryImportResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), runId: z.string().min(1).max(100), issueId: z.string().min(1).max(100).nullable(), reused: z.boolean() }),
  z.object({ status: z.enum(["invalid_input", "not_found", "unreadable", "unavailable", "cancelled", "failed"]) }),
])
export type AgentHistoryImportResult = z.infer<typeof agentHistoryImportResult>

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
     * Installing the app makes this computer a device: once per signed-in account the
     * page asks main to install (no device, or someone else's) or repair (the
     * daemon does not answer: restart, else install). Progress arrives through
     * onChange as 添加这台电脑.
     */
    autoLocal?(action: "install" | "repair"): Promise<SshInstallState | null>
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
   * Login. The long-lived session token stays in the main process (macOS
   * Keychain via safeStorage); the renderer only gets short-lived JWTs.
   */
  auth: {
    getState(): Promise<AuthState>
    /** Opens the system browser on the provider's sign-in page. */
    signIn(provider: z.infer<typeof authProvider>): Promise<AuthState>
    /** Dev flavor only: signs in the dev user through the server's dev login. */
    devSignIn(): Promise<AuthState>
    signOut(): Promise<AuthState>
    /** Short-lived JWT for zero-cache and the relay. */
    getToken(): Promise<AccessToken>
    /**
     * Opens the system browser on a provider's consent screen to link it to
     * the signed-in person, or to refresh a grant we already hold (ORV-26).
     * The flow finishes in the browser, so this resolves once it is open.
     *
     * It lives here rather than on the server because starting it needs the
     * Better Auth session, which never leaves the main process; the server
     * only ever sees the resulting `account` row. The provider is a plain
     * string because it comes from the server's own account list, and main
     * checks it against the providers this build signs in with.
     */
    linkAccount(provider: string): Promise<void>
    /** Called whenever the state changes; returns an unsubscribe function. */
    onChange(listener: (state: AuthState) => void): () => void
  }
  settings: {
    getAll(): Promise<Settings>
    set<K extends SettingsKey>(key: K, value: Settings[K]): Promise<Settings>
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
    /**
     * Makes sure the daemon is signed in as the current person for this
     * workspace, running the device login in main when it is not.
     */
    link(workspaceId: string): Promise<LocalDevice>
    /** Native folder picker; main checks the folder is in a git repo. */
    pickRepo(): Promise<PickRepoResult>
    /** GUI editors main can open with a fixed launcher. Optional on older shells. */
    repoEditors?(): Promise<RepoEditor[]>
    /** Opens the repository in one editor returned by `repoEditors`. Optional on older shells. */
    openRepoEditor?(path: string, editorId: string): Promise<RepoActionResult>
    /** Opens the repository in the system file browser. Optional on older shells. */
    revealRepo?(path: string): Promise<RepoActionResult>
    /** Opens a terminal whose working directory is the repository. Optional on older shells. */
    openRepoTerminal?(path: string): Promise<RepoActionResult>
    /** Claude Code / Codex sign-in on this computer and the plan, for 已检测到. Optional on older shells. */
    agentLogins?(): Promise<AgentLogins>
    /** Read-only local Claude Code/Codex history discovery. Optional on older shells. */
    agentHistory?(): Promise<AgentHistoryEntry[]>
    /** Imports one discovered local history by its opaque source id directly from main; transcript content never crosses IPC. Optional on older shells. */
    importAgentHistory?(sourceId: string): Promise<AgentHistoryImportResult>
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
export type { BundledBridge, BundledSession, BundledSignIn, BundledLiveEvent, BundledViewerInput, BundledViewerEvent, BundledViewerResult, BundledServer, BundledServerState, BundledServerProbe, BundledTelemetryState } from './bundled'

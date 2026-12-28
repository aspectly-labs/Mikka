# Web and desktop clients

Mikka ships two clients over one UI:

- **Web** — the shared React renderer built with Vite, served by the
  Hono/Nitro application in `apps/api`, in a browser.
- **Desktop** — Electron bundles the same React components, fonts and styles,
  serves them from `mikka://app/mikka`, and injects
  `window.mikka` (`packages/protocol/src/bridge.ts`).

The local renderer decision is recorded in
[`2026-11-05-1615-desktop-bundled-renderer.md`](decisions/2026-11-05-1615-desktop-bundled-renderer.md).
Both builds use `apps/web/src/main.tsx` from Mikka-frontend. The Electron
main process validates desktop operations and keeps the session credential
and live-push tickets out of the renderer.

## Capability matrix

| Capability | Web | Desktop |
| --- | --- | --- |
| Server selection (`bundled.server.select`) | no | yes, bundled renderer |
| Local daemon identity (`device.status`) | no | yes, from the daemon on this computer |
| System notifications (`notifications.show`) | no | yes |
| Dock/taskbar badge (`notifications.setBadge`) | no | yes |
| Native folder picker (`device.pickRepo`) | no | yes, native dialog and Git repository validation |
| Quota snapshot from the local daemon (`quota.get`) | no | yes |
| Native preferences (`appSettings.read`, `appSettings.write`) | no | yes, login on supported systems, tray visibility and sleep prevention |

Both clients render HTML artifacts in a sandboxed frame through
`ArtifactHtmlPreview` or `ArtifactWindow` in Mikka-frontend. The bundled
renderer already uses these components. Custom renderers using the retired
`window.mikka.preview.html` method must use the same artifact view.

## Rules

- The preload exposes native methods to the app’s top-level page. Use the
  methods available on `window.mikka`. Never infer native capabilities from
  the user agent or a query parameter.
- Settings are one surface shared by both clients (`docs/settings.md`, Figma
  `503:7105`): devices live in Settings › 设备, not on a standalone page. The
  desktop shell does not add a second settings surface.
- `本机` follows R-23 and is a product grouping, not a platform signal: it
  describes directly connected machines, on the web and on the desktop alike.
- The desktop renderer keeps the Dock badge at the number of runs waiting for
  the person. Transitions into 等你 or failure, and success when 线程完成 is on,
  are candidates for a Decisions API judgement before a system notification
  is shown. Clicking it opens the issue and its referenced run. The first snapshot after launch
  is a baseline, so opening the app never replays old notifications.
- The bundled desktop keeps its bearer session in main and encrypts persisted
  state with Electron's OS-backed `safeStorage`; unavailable or insecure storage
  fails closed. Google/GitHub authentication stays in the system browser and
  returns through the existing one-use PKCE loopback exchange. The renderer
  receives only the safe user summary and public session id. Native preferences
  stay on this computer. Updates use `electron-updater` with published GitHub
  Releases and exclude drafts.
- The bundled desktop connects to Mikka Cloud or a self-hosted server (#1557,
  [decision](decisions/2026-11-06-2300-desktop-connects-to-self-hosted-servers.md)).
  Each stored account names its server; main sends an account's bearer only to
  that exact probed origin and base path, and the page's `app.serverUrl`,
  `openExternal` origin, sign-in handoff, live ticket request and the daemon
  installed on this computer follow the current account's server. The renderer
  never chooses an unprobed server.
- `MIKKA_DESKTOP_RENDERER=hosted` retains the previous web-session renderer for
  explicit rollback during #1415. `Mikka Dev` uses a separate profile and never
  checks or installs production desktop updates.
- The desktop window is opaque on every platform, with no vibrancy material
  ([decision](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/decisions/2026-11-17-1500-desktop-window-opaque.md)). On macOS
  the window keeps the inset traffic lights over the page's own top bar
  (`apps/desktop/src/main/window-appearance.ts`). Controls over a drag strip
  are `-webkit-app-region: no-drag`, and a strip never extends under a control
  that sits outside it (the official frame ends the window bar short of the
  work area's open button), so only empty bar space moves the window.
- Feature flags (PostHog) gate rollout; capabilities gate possibility. Compose
  them with `&&`, never substitute one for the other.

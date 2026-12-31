import type { WebContents } from 'electron'
import { BUNDLED_IPC } from '@mikka/protocol/ipc'
import { isTrustedFrame, trimTrailingChar } from './security'

export type BundledSessionChange = { pendingReturn: true }
type Contents = Pick<WebContents, 'isDestroyed' | 'getURL' | 'send'>
type ScopeWindow = { isDestroyed(): boolean; destroy(): void; webContents: Contents }

/** Only standalone artifact preview pop-outs belong to the artifact preview set. */
export function isArtifactPreviewUrl(url: string, rendererUrl: string): boolean {
  const parsed = URL.parse(url)
  const base = URL.parse(rendererUrl)
  if (!parsed || !base || `${parsed.protocol}//${parsed.host}` !== `${base.protocol}//${base.host}`) return false
  const prefix = trimTrailingChar(base.pathname, '/')
  return parsed.pathname.startsWith(`${prefix}/preview/artifacts/`) || parsed.pathname.startsWith(`${prefix}/en/preview/artifacts/`)
}

/** A successful PKCE return will load a new main document. Other windows still
 * retire their old account immediately; ordinary changes refresh every window.
 * @internal */
export function notifyBundledSessionChange(contents: readonly Contents[], main: Contents | null, pageURL: string, change?: BundledSessionChange) {
  for (const target of contents) {
    if (target.isDestroyed() || !isTrustedFrame(target.getURL(), pageURL) || change?.pendingReturn && target === main) continue
    target.send(BUNDLED_IPC.sessionChanged)
  }
}

/** Destroys only artifact preview windows while keeping main and child workspace
 * windows open so every workspace window cleanly returns to sign-in. */
export function closeBundledWindows(options: {
  artifactPreviews: Iterable<ScopeWindow>
  workspaceWindows: readonly ScopeWindow[]
  main: ScopeWindow | null
  pageURL: string
  notify: boolean
  change?: BundledSessionChange
}): void {
  for (const preview of options.artifactPreviews) {
    if (!preview.isDestroyed()) preview.destroy()
  }
  if (!options.notify) return
  notifyBundledSessionChange(
    options.workspaceWindows.map(win => win.webContents),
    options.main && !options.main.isDestroyed() ? options.main.webContents : null,
    options.pageURL,
    options.change,
  )
}

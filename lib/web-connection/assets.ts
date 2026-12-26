import { withBasePath } from '../base-path'
import { WebConnectionError, type WebServerDirectory } from './client'

const objects = new Set<string>(), windows = new Set<Window>()
export function clearWebServerAssets() {
  for (const url of objects) URL.revokeObjectURL(url)
  objects.clear()
  for (const opened of windows) opened.close()
  windows.clear()
}

export function connectedAssetPath(path: string, origin: string): string {
  const value = new URL(path, origin)
  if (value.origin !== origin || value.username || value.password || value.hash
    || !value.pathname.startsWith(withBasePath('/api/'))) throw new WebConnectionError('web_connection_origin_refused')
  return value.href
}

/** Navigations cannot carry a bearer. Fetch through the selected transport and
 * return a non-executable download. Never make remote HTML an app-origin blob. */
async function downloadServerFile(directory: WebServerDirectory, path: string) {
  const response = await directory.fetch(connectedAssetPath(path, directory.app.origin), { cache: 'no-store' })
  if (!response.ok) throw new WebConnectionError('web_connection_download_failed')
  const bytes = await response.arrayBuffer()
  if (!directory.isCurrentResponse(response)) throw new WebConnectionError('web_connection_session_changed')
  const filename = response.headers.get('content-disposition')?.match(/filename="([^"\r\n]+)"/)?.[1] ?? null
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
  objects.add(url)
  const download = document.createElement('a')
  download.href = url
  download.download = filename ?? 'artifact'
  download.rel = 'noopener'
  download.click()
}

export async function readConnectedFrame(directory: WebServerDirectory, path: string, signal?: AbortSignal) {
  if (!directory.getSnapshot().account) throw new WebConnectionError('web_connection_session_changed')
  const response = await directory.fetch(connectedAssetPath(path, directory.app.origin), { cache: 'no-store', signal })
  if (!response.ok) throw new WebConnectionError('web_connection_download_failed')
  const html = await response.text()
  if (!directory.isCurrentResponse(response)) throw new WebConnectionError('web_connection_session_changed')
  return html
}

/** Remote HTML always stays inside an opaque sandbox, including when opened in a separate window. */
export function openConnectedAsset(directory: WebServerDirectory, path: string, kind: 'download' | 'frame') {
  if (!directory.getSnapshot().account) return Promise.reject(new WebConnectionError('web_connection_session_changed'))
  if (kind === 'download') return downloadServerFile(directory, path)
  const opened = window.open('about:blank', '_blank')
  if (!opened) return Promise.reject(new WebConnectionError('web_connection_popup_blocked'))
  opened.opener = null
  windows.add(opened)
  return readConnectedFrame(directory, path).then(html => {
    if (opened.closed) throw new WebConnectionError('web_connection_session_changed')
    const frame = opened.document.createElement('iframe')
    frame.sandbox.add('allow-scripts')
    frame.referrerPolicy = 'no-referrer'
    frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0'
    frame.srcdoc = html
    opened.document.body.replaceChildren(frame)
  }).catch(error => { opened.close(); windows.delete(opened); throw error })
}

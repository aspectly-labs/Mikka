// Preload-only channel. The renderer's app.openExternal remains restricted to
// the selected server, including authenticated browser handoffs.
export const ACTIVATE_LINK = 'bundled:activate-link'

/** Capture the anchor before page handlers can change its destination. */
export function activatedLink(event: MouseEvent): string | null {
  if (!event.isTrusted || event.defaultPrevented || event.button !== (event.type === 'auxclick' ? 1 : 0)) return null
  const link = event.composedPath().find(node => node instanceof HTMLAnchorElement)
  if (!link || link.hasAttribute('download') || !['https:', 'http:', 'mailto:'].includes(link.protocol)) return null
  event.preventDefault()
  return link.href
}

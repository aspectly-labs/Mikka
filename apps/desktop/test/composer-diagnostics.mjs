// Read-only, bounded observation for a failed real lifecycle draft assertion.
// Text, storage keys, account/workspace IDs and request URLs never leave the page.
export function installComposerDiagnostics() {
  if (window.__mikkaComposerDiagnostics) return
  const events = [], nodes = new WeakMap()
  let nextNode = 0, dropped = 0, previousNode = null
  const identity = node => {
    if (!node) return null
    if (!nodes.has(node)) nodes.set(node, ++nextNode)
    return nodes.get(node)
  }
  const snapshot = node => {
    const current = document.querySelector('[data-slot="composer"] textarea')
    return {
      currentNode: identity(current), eventNode: identity(node), connected: node ? node.isConnected : null,
      length: current?.value.length ?? null, eventLength: node?.value.length ?? null,
      disabled: current?.disabled ?? null, readOnly: current?.readOnly ?? null,
      composers: document.querySelectorAll('[data-slot="composer"] textarea').length,
    }
  }
  const record = (kind, node) => {
    if (events.length === 32) { events.shift(); dropped++ }
    events.push({ kind, at: Math.round(performance.now()), ...snapshot(node) })
  }
  document.addEventListener('input', event => {
    const node = event.target
    if (!(node instanceof HTMLTextAreaElement) || !node.matches('[data-slot="composer"] textarea')) return
    record('input', node)
    queueMicrotask(() => record('after-input', node))
  }, true)
  const observer = new MutationObserver(() => {
    const current = document.querySelector('[data-slot="composer"] textarea')
    if (current !== previousNode) { previousNode = current; record('composer-changed') }
  })
  observer.observe(document, { childList: true, subtree: true })
  window.__mikkaComposerDiagnostics = { read: () => ({ state: 'observed', dropped, current: snapshot(), events: [...events] }) }
  previousNode = document.querySelector('[data-slot="composer"] textarea')
  record('installed')
}

export async function observeComposerDiagnostics(page) {
  await page.addInitScript(installComposerDiagnostics).catch(() => {})
  // firstWindow can precede the initial document commit; addInitScript covers it.
  await page.evaluate(installComposerDiagnostics).catch(() => {})
}

export async function readComposerDiagnostics(page) {
  try {
    return await page.evaluate(() => window.__mikkaComposerDiagnostics?.read() ?? { state: 'not-installed' })
  } catch { return { state: 'unavailable' } }
}

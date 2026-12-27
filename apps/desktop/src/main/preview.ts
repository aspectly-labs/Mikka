import { randomUUID } from 'node:crypto'

import { PREVIEW_CSP_HEADER, PREVIEW_SCHEME, previewHtml } from '@mikka/protocol/preview'

const HOST = 'preview'
const MAX_PAGES = 32
const TTL_MS = 30 * 60 * 1000

type Page = { html: string; expires: number }

/** Bounded in-memory pages behind the opaque preview scheme. */
export class PreviewStore {
  private pages = new Map<string, Page>()

  constructor(private now: () => number = Date.now) {}

  add(input: unknown): string {
    const parsed = previewHtml.safeParse(input)
    if (!parsed.success) throw new Error('Invalid preview HTML')
    this.prune()
    while (this.pages.size >= MAX_PAGES) {
      const oldest = this.pages.keys().next().value
      if (!oldest) break
      this.pages.delete(oldest)
    }
    const id = randomUUID()
    this.pages.set(id, { html: parsed.data, expires: this.now() + TTL_MS })
    return `${PREVIEW_SCHEME}://${HOST}/${id}`
  }

  get(url: string): string | null {
    let parsed: URL
    try { parsed = new URL(url) } catch { return null }
    if (parsed.protocol !== `${PREVIEW_SCHEME}:` || parsed.host !== HOST) return null
    const id = parsed.pathname.replace(/^\//, '')
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) || parsed.pathname !== `/${id}`) return null
    const page = this.pages.get(id)
    if (!page) return null
    if (page.expires <= this.now()) {
      this.pages.delete(id)
      return null
    }
    return page.html
  }

  private prune(): void {
    const now = this.now()
    for (const [id, page] of this.pages) if (page.expires <= now) this.pages.delete(id)
  }
}

function response(status: number, body: string | null, type = 'text/plain; charset=utf-8'): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': type,
      'content-security-policy': PREVIEW_CSP_HEADER,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  })
}

/** Serves one stored HTML string and nothing else; no path or host input reaches the filesystem. */
export function previewProtocol(store: PreviewStore): (request: Request) => Promise<Response> {
  return async request => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return response(405, 'method_not_allowed')
    const html = store.get(request.url)
    if (html === null) return response(404, 'not_found')
    return response(200, request.method === 'HEAD' ? null : html, 'text/html; charset=utf-8')
  }
}

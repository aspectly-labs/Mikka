import { randomBytes } from 'node:crypto'

/**
 * The system URL scheme of this build. It only asks the app to come to the
 * front after a browser sign-in; it carries no code, token or page. It is not
 * the internal `mikka://app/…` scheme that serves the bundled renderer, so an
 * outside link can never reach that protocol handler. Dev builds get their own
 * scheme so a "Mikka Dev" and an installed Mikka never take each other's links.
 */
export function appLinkScheme(flavor: string): string {
  return flavor === 'dev' ? 'mikka-dev-auth' : 'mikka-auth'
}

const TTL_MS = 10 * 60_000
const LIMIT = 8

/** Windows and Linux pass an opened link to the running app as a command-line argument. */
export function appLinkFromArgv(argv: readonly string[], scheme: string): string | null {
  return argv.find(arg => arg.toLowerCase().startsWith(`${scheme}:`)) ?? null
}

/**
 * Links this app handed to a sign-in callback page. A link counts only while
 * its sign-in is recent; the page's 「打开 Mikka」 button may open it again.
 */
export class AppLinks {
  private readonly pending = new Map<string, number>()
  constructor(readonly scheme: string, private readonly now: () => number = Date.now) {}

  issue(): string {
    this.prune()
    while (this.pending.size >= LIMIT) this.pending.delete(this.pending.keys().next().value!)
    const link = `${this.scheme}://auth/done?id=${randomBytes(24).toString('base64url')}`
    this.pending.set(link, this.now() + TTL_MS)
    return link
  }

  accepts(raw: unknown): boolean {
    this.prune()
    if (typeof raw !== 'string' || raw.length > 256) return false
    // Only the scheme is case-insensitive. Compare the rest exactly as issued,
    // before a URL parser can normalize extra separators or encoded parameters.
    const colon = raw.indexOf(':')
    return colon > 0 && this.pending.has(raw.slice(0, colon).toLowerCase() + raw.slice(colon))
  }

  private prune(): void {
    const now = this.now()
    for (const [link, expires] of this.pending) if (expires <= now) this.pending.delete(link)
  }
}

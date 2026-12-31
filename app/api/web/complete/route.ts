import { createHash } from 'node:crypto'
import { defineRoute } from '@/lib/primitives/define-route'
import { webAuthHeaders } from '@/lib/web-connection/auth-server'
import { webConnectionEnabled, webConnectionURL } from '@/lib/web-connection/policy'

// Only the administrator's canonical HTTPS origin enters the document. Neither
// the request nor the fragment can choose where a login proof is delivered.
const handoff = (origin: string) => `(() => {
  const fragment = location.hash;
  history.replaceState(null, '', location.pathname);
  const params = new URLSearchParams(fragment.slice(1));
  const origin = ${JSON.stringify(origin)};
  if (window.top !== window || !window.opener || window.opener === window || window.opener.closed) return;
  if (params.getAll('opener').length !== 1 || params.get('opener') !== origin) return;
  const state = params.get('state');
  const code = params.get('code');
  if (params.getAll('state').length !== 1 || params.getAll('code').length !== 1 || !/^[A-Za-z0-9_-]{16,128}$/.test(state || '') || !/^[A-Za-z0-9_-]{32,128}$/.test(code || '')) return;
  const message = { type: 'mikka.web.handoff', state, code };
  window.opener.postMessage(message, origin);
  window.close();
})();`
export const GET = defineRoute(
  { auth: 'public', origin: 'any', workspace: 'none' },
  () => {
    const app = webConnectionURL()
    if (!app || !webConnectionEnabled()) return new Response(null, { status: 403, headers: webAuthHeaders })
    const handoffScript = handoff(new URL(app).origin)
    const digest = createHash('sha256').update(handoffScript).digest('base64')
    return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Mikka</title></head><body><script>${handoffScript}</script></body></html>`, { headers: {
      ...webAuthHeaders, 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'sha256-${digest}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'Cross-Origin-Opener-Policy': 'unsafe-none',
    } })
  },
)

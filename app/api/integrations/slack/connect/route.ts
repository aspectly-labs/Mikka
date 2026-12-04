import { RouteResponse } from '@/lib/server-runtime/server'
import { auth } from '@/lib/auth'
import { withBasePath } from '@/lib/base-path'
import { pool } from '@/lib/db'
import { withRequestLog } from '@/lib/request-log'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { authorizeSlack, installPlatform, SLACK_CALLBACK_PATH, SLACK_INSTALL_RETURN_PATH, SLACK_STATE_COOKIE } from '@/lib/slack/install-provider'
import { isSlackSettingsSection, SLACK_SETTINGS_RETURN_COOKIE } from '@/lib/slack/browser-return'
import { consumeInstall, startInstall } from '@/lib/slack/installation-store'
import { defineRoute } from '@/lib/primitives/define-route'

const path = '/api/integrations/slack/connect'
async function handle(request: Request) {
  const url = new URL(request.url),
    intent = url.searchParams.get('intent') ?? ''
  const requested = url.searchParams.get('settings')
  const settings = url.searchParams.getAll('settings').length === 1 && isSlackSettingsSection(requested) ? requested : null
  const platform = installPlatform()
  const back = new URL(SLACK_INSTALL_RETURN_PATH, url.origin)
  if (!platform || !/^[A-Za-z0-9_-]{43}$/.test(intent)) return RouteResponse.redirect(back)
  const session = await auth.api.getSession({ headers: request.headers })
  if (!session?.user) {
    const query = new URLSearchParams({ intent })
    if (settings) query.set('settings', settings)
    const next = path + '?' + query
    return RouteResponse.redirect(new URL(withBasePath('/sign-in?next=' + encodeURIComponent(next)), url.origin))
  }
  try {
    const workspace = await consumeInstall(pool, session.user.id, intent, 'handoff')
    if (!workspace) return RouteResponse.redirect(back)
    const state = await withTaskWorkspace(session.user, workspace, () =>
      startInstall(pool, session.user.id, workspace, 'oauth'),
    )
    const response = RouteResponse.redirect(authorizeSlack(platform, state))
    const cookie = {
      httpOnly: true,
      secure: new URL(platform.redirect).protocol === 'https:',
      sameSite: 'lax' as const,
      path: SLACK_CALLBACK_PATH,
      maxAge: 600,
    }
    response.cookies.set(SLACK_STATE_COOKIE, state, cookie)
    if (settings) response.cookies.set(SLACK_SETTINGS_RETURN_COOKIE, `${state}.${settings}`, cookie)
    response.headers.set('Cache-Control', 'no-store')
    response.headers.set('Referrer-Policy', 'no-referrer')
    return response
  } catch {
    return RouteResponse.redirect(back)
  }
}
const unguardedGET = withRequestLog(path, handle)
export const GET = defineRoute(
  {
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  ({ request }) => unguardedGET(request),
)

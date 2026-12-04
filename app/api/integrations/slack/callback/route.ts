import { cookies } from '@/lib/server-runtime/headers'
import { RouteResponse } from '@/lib/server-runtime/server'
import { auth } from '@/lib/auth'
import { withBasePath } from '@/lib/base-path'
import { pool } from '@/lib/db'
import { withRequestLog } from '@/lib/request-log'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { installPlatform, redeemSlackCode, SLACK_CALLBACK_PATH, SLACK_INSTALL_RETURN_PATH, SLACK_STATE_COOKIE } from '@/lib/slack/install-provider'
import { isSlackSettingsSection, SLACK_SETTINGS_RETURN_COOKIE } from '@/lib/slack/browser-return'
import { acceptInstall, consumeInstall } from '@/lib/slack/installation-store'
import { defineRoute } from '@/lib/primitives/define-route'

async function handle(request: Request) {
  const url = new URL(request.url),
    platform = installPlatform()
  let back = new URL(SLACK_INSTALL_RETURN_PATH, url.origin)
  const redirect = () => {
    const response = RouteResponse.redirect(back)
    const clear = {
      httpOnly: true,
      sameSite: 'lax' as const,
      secure: url.protocol === 'https:',
      path: SLACK_CALLBACK_PATH,
      maxAge: 0,
    }
    response.cookies.set(SLACK_STATE_COOKIE, '', clear)
    response.cookies.set(SLACK_SETTINGS_RETURN_COOKIE, '', clear)
    response.headers.set('Cache-Control', 'no-store')
    response.headers.set('Referrer-Policy', 'no-referrer')
    return response
  }
  const state = url.searchParams.get('state') ?? '',
    code = url.searchParams.get('code')
  if (!platform || !/^[A-Za-z0-9_-]{43}$/.test(state)) return redirect()
  const jar = await cookies()
  if (jar.get(SLACK_STATE_COOKIE)?.value !== state) return redirect()
  const session = await auth.api.getSession({ headers: request.headers })
  if (!session?.user) return redirect()
  try {
    const workspace = await consumeInstall(pool, session.user.id, state, 'oauth')
    if (!workspace) return redirect()
    const context = jar.get(SLACK_SETTINGS_RETURN_COOKIE)?.value
    const prefix = `${state}.`
    const section = context?.startsWith(prefix) ? context.slice(prefix.length) : null
    const returnsToSettings = isSlackSettingsSection(section)
    const error = url.searchParams.get('error')
    const validCode = code && code.length <= 2048 && error === null ? code : null
    if (!returnsToSettings && !validCode) return redirect()
    await withTaskWorkspace(session.user, workspace, async () => {
      if (returnsToSettings) {
        const installation = error === 'access_denied' ? 'cancelled' : 'failed'
        const params = new URLSearchParams({ section, workspace, app: 'slack', installation })
        back = new URL(withBasePath(`/settings?${params}`), url.origin)
      }
      if (!validCode) return
      const grant = await redeemSlackCode(platform, validCode)
      await acceptInstall(pool, session.user.id, workspace, grant)
    })
    if (validCode) {
      back.searchParams.set('installation', 'connected')
      if (!returnsToSettings) back.searchParams.set('workspaceId', workspace)
    }
  } catch {
    /* The state is single-use. An installation conflict cannot overwrite a previous grant. */
  }
  return redirect()
}
const unguardedGET = withRequestLog('/api/integrations/slack/callback', handle)
export const GET = defineRoute(
  {
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  ({ request }) => unguardedGET(request),
)

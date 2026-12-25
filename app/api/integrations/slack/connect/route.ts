import { z } from 'zod'
import { RouteResponse } from '@/lib/server-runtime/server'
import { auth } from '@/lib/auth'
import { withBasePath } from '@/lib/base-path'
import { pool } from '@/lib/db'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { authorizeSlack, installPlatform, SLACK_CALLBACK_PATH, SLACK_INSTALL_RETURN_PATH, SLACK_STATE_COOKIE } from '@/lib/slack/install-provider'
import { isSlackSettingsSection, SLACK_SETTINGS_RETURN_COOKIE } from '@/lib/slack/browser-return'
import { consumeInstall, startInstall } from '@/lib/slack/installation-store'
import { defineRoute } from '@/lib/primitives/define-route'

const path = '/api/integrations/slack/connect'
const slackIntentSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

function isTrustedSlackAuthorizeUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:'
      && parsed.origin === 'https://slack.com'
      && parsed.pathname === '/oauth/v2/authorize'
      && !parsed.username
      && !parsed.password
      && !parsed.hash
  } catch {
    return false
  }
}

function redirectNoStore(target: string | URL): RouteResponse {
  const response = RouteResponse.redirect(target)
  response.headers.set('Cache-Control', 'no-store')
  response.headers.set('Referrer-Policy', 'no-referrer')
  return response
}

async function handle(request: Request) {
  const url = new URL(request.url)
  const platform = installPlatform()
  const back = new URL(SLACK_INSTALL_RETURN_PATH, url.origin)
  const intentValues = url.searchParams.getAll('intent')
  if (!platform || intentValues.length !== 1) return redirectNoStore(back)
  const parsedIntent = slackIntentSchema.safeParse(intentValues[0])
  if (!parsedIntent.success) return redirectNoStore(back)
  const intent = parsedIntent.data

  const settingsValues = url.searchParams.getAll('settings')
  const requested = settingsValues.length === 1 ? settingsValues[0] : null
  const settings = isSlackSettingsSection(requested) ? requested : null

  let session: Awaited<ReturnType<typeof auth.api.getSession>>
  try {
    session = await auth.api.getSession({ headers: request.headers })
  } catch {
    return redirectNoStore(back)
  }
  if (!session?.user) {
    const query = new URLSearchParams({ intent })
    if (settings) query.set('settings', settings)
    const next = path + '?' + query
    return redirectNoStore(new URL(withBasePath('/sign-in?next=' + encodeURIComponent(next)), url.origin))
  }
  try {
    const workspace = await consumeInstall(pool, session.user.id, intent, 'handoff')
    if (!workspace) return redirectNoStore(back)
    const state = await withTaskWorkspace(session.user, workspace, () =>
      startInstall(pool, session.user.id, workspace, 'oauth'),
    )
    const authorizeUrl = authorizeSlack(platform, state)
    if (!isTrustedSlackAuthorizeUrl(authorizeUrl)) return redirectNoStore(back)
    const response = redirectNoStore(authorizeUrl)
    const cookie = {
      httpOnly: true,
      secure: new URL(platform.redirect).protocol === 'https:',
      sameSite: 'lax' as const,
      path: SLACK_CALLBACK_PATH,
      maxAge: 600,
    }
    response.cookies.set(SLACK_STATE_COOKIE, state, cookie)
    if (settings) response.cookies.set(SLACK_SETTINGS_RETURN_COOKIE, `${state}.${settings}`, cookie)
    return response
  } catch {
    return redirectNoStore(back)
  }
}

export const GET = defineRoute(
  {
    route: path,
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  ({ request }) => handle(request),
)


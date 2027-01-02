import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { cookies } from '@/lib/server-runtime/headers'
import { RouteResponse } from '@/lib/server-runtime/server'
import { auth } from '@/lib/auth'
import { withBasePath } from '@/lib/base-path'
import { pool } from '@/lib/db'
import { workspaceListChanged } from '@/lib/live/lists'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { installPlatform, redeemSlackCode, SLACK_CALLBACK_PATH, SLACK_INSTALL_RETURN_PATH, SLACK_STATE_COOKIE } from '@/lib/slack/install-provider'
import { isSlackSettingsSection, SLACK_SETTINGS_RETURN_COOKIE } from '@/lib/slack/browser-return'
import { acceptInstall, consumeInstall } from '@/lib/slack/installation-store'
import { defineRoute } from '@/lib/primitives/define-route'
import { safeErrorSummary } from '@/lib/primitives/cleanup'

const slackStateSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const slackCodeSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(value => ![...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))

function constantTimeStateMatch(expected: string | undefined, actual: string): boolean {
  if (!expected) return false
  const left = Buffer.from(expected, 'utf8')
  const right = Buffer.from(actual, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

async function handle(request: Request) {
  const url = new URL(request.url)
  const platform = installPlatform()
  let back = new URL(SLACK_INSTALL_RETURN_PATH, url.origin)
  const redirect = () => {
    const response = RouteResponse.redirect(back)
    const clear = {
      httpOnly: true,
      sameSite: 'lax' as const,
      secure: url.protocol === 'https:' || (platform ? new URL(platform.redirect).protocol === 'https:' : false),
      path: SLACK_CALLBACK_PATH,
      maxAge: 0,
    }
    response.cookies.set(SLACK_STATE_COOKIE, '', clear)
    response.cookies.set(SLACK_SETTINGS_RETURN_COOKIE, '', clear)
    response.headers.set('Cache-Control', 'no-store')
    response.headers.set('Referrer-Policy', 'no-referrer')
    return response
  }

  const stateValues = url.searchParams.getAll('state')
  const codeValues = url.searchParams.getAll('code')
  const errorValues = url.searchParams.getAll('error')
  if (!platform || stateValues.length !== 1 || codeValues.length > 1 || errorValues.length > 1) {
    return redirect()
  }
  const parsedState = slackStateSchema.safeParse(stateValues[0])
  if (!parsedState.success) return redirect()
  const state = parsedState.data

  const jar = await cookies()
  if (!constantTimeStateMatch(jar.get(SLACK_STATE_COOKIE)?.value, state)) return redirect()
  let session: Awaited<ReturnType<typeof auth.api.getSession>>
  try {
    session = await auth.api.getSession({ headers: request.headers })
  } catch {
    return redirect()
  }
  if (!session?.user) return redirect()
  try {
    const workspace = await consumeInstall(pool, session.user.id, state, 'oauth')
    if (!workspace) return redirect()
    const context = jar.get(SLACK_SETTINGS_RETURN_COOKIE)?.value
    const prefix = `${state}.`
    const section = context?.startsWith(prefix) ? context.slice(prefix.length) : null
    const returnsToSettings = isSlackSettingsSection(section)
    const error = errorValues[0] ?? null
    const rawCode = codeValues[0] ?? null
    const parsedCode = rawCode !== null && error === null ? slackCodeSchema.safeParse(rawCode) : null
    const validCode = parsedCode?.success ? parsedCode.data : null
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
      await workspaceListChanged(pool, workspace, ['workspace_settings'])
    })
    if (validCode) {
      back.searchParams.set('installation', 'connected')
      if (!returnsToSettings) back.searchParams.set('workspaceId', workspace)
    }
  } catch (error) {
    // The state is single-use; an installation conflict cannot overwrite a previous grant.
    console.warn('[integrations/slack] OAuth callback did not complete', safeErrorSummary(error))
  }
  return redirect()
}

export const GET = defineRoute(
  {
    route: '/api/integrations/slack/callback',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  ({ request }) => handle(request),
)


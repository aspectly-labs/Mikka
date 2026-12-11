import { RouteResponse } from '@/lib/server-runtime/server'
import { afterJob } from '@/lib/background'
import { pool } from '@/lib/db'
import type { ApiSession } from '@/lib/api-auth'
import type { SuggestionSource } from '@/lib/db/schema'
import { ACTION_LOCALES, type ActionLocale } from '@/lib/suggestions/action-title'
import { rememberLocale } from '@/lib/suggestions/action-title-server'
import { listSuggestions, recordTimeZone } from '@/lib/suggestions/store'
import { desktopSameOriginRequest } from '@/lib/desktop-auth'
import { defineRoute } from '@/lib/primitives/define-route'


const headers = { 'Cache-Control': 'private, no-store' }

/** The suggestions already handed over (an execution exists), by id: the list leaves them out of its groups. */
async function startedSuggestions(userId: string, ids: string[]) {
  const executions = ids.length ? (await pool.query('SELECT "suggestionId",status,"runId","subagentId" FROM suggestion_executions WHERE "ownerId"=$1 AND "suggestionId"=ANY($2::uuid[])', [userId, ids])).rows : []
  return new Map(executions.map(row => [row.suggestionId as string, row]))
}

/** Older web clients report their browser context on the list URL. Retire this
 * bridge after the frontend moves those reports to an explicit preference write (#4066).
 * A browser-declared speculative request is never a preference report.
 */
function rememberLegacyBrowserContext(request: Request, userId: string) {
  if (!desktopSameOriginRequest(request)) return
  const prefetch = ['sec-purpose', 'purpose'].some(name =>
    request.headers.get(name)?.split(';', 1)[0]?.trim().toLowerCase() === 'prefetch')
  if (prefetch) return
  const params = new URL(request.url).searchParams
  const browserTimeZone = params.get('tz')
  if (browserTimeZone) {
    afterJob('after:record-time-zone', async () => {
      try { await recordTimeZone(userId, browserTimeZone) }
      catch (error) { console.error('Time zone could not be saved', error instanceof Error ? error.message : error) }
    })
  }
  const locale = params.get('locale')
  if (locale && (ACTION_LOCALES as readonly string[]).includes(locale)) {
    afterJob('after:remember-locale', async () => {
      try { await rememberLocale(userId, locale as ActionLocale) }
      catch (error) { console.error('Remembering the locale failed', error instanceof Error ? error.message : error) }
    })
  }
}

/** The list only projects existing suggestions and executions. The scheduled
 * reconcile and briefing jobs, not opening the inbox, own maintenance and delivery.
 */
async function handleGET(request: Request, user: ApiSession['user']) {
  const countOnly = new URL(request.url).searchParams.get('count') === '1'
  if (!countOnly) rememberLegacyBrowserContext(request, user.id)
  const items = await listSuggestions(user.id)
  const execution = await startedSuggestions(user.id, items.map(item => item.id))
  if (countOnly) {
    return RouteResponse.json({ count: items.filter(item => !execution.has(item.id)).length }, { headers })
  }
  const groups = new Map<SuggestionSource, typeof items>()
  for (const item of items) if (!execution.has(item.id)) groups.set(item.source, [...groups.get(item.source) ?? [], item])
  const view = (item: (typeof items)[number]) => ({ id: item.id, source: item.source, action: item.action, title: item.title, actionTitle: item.actionTitle, url: item.url, actor: item.actor, required: item.required, occurredAt: item.occurredAt })
  return RouteResponse.json({
    inProgress: items.filter(item => ['starting', 'running'].includes(execution.get(item.id)?.status)).map(item => ({ ...view(item), state: execution.get(item.id)?.status, runId: execution.get(item.id)?.runId, subagentId: execution.get(item.id)?.subagentId })),
    groups: [...groups].map(([source, list]) => ({ source, items: list.map(view) })),
  }, { headers })
}

export const GET = defineRoute<'session', 'none'>(
  {
    route: '/api/suggestions',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, user }) => handleGET(request, user),
)

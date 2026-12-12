import { RouteResponse } from '@/lib/server-runtime/server'
import { afterJob } from '@/lib/background'
import { pool } from '@/lib/db'
import type { ApiSession } from '@/lib/api-auth'
import type { SuggestionSource } from '@/lib/db/schema'
import { ACTION_LOCALES, type ActionLocale } from '@/lib/suggestions/action-title'
import { rememberLocale } from '@/lib/suggestions/action-title-server'
import { ensureComposioTriggers } from '@/lib/suggestions/sources'
import { listSuggestions, recordTimeZone, todaysBriefing } from '@/lib/suggestions/store'
import { manualTimeZone } from '@/lib/suggestions/time-zone'
import { defineRoute } from '@/lib/primitives/define-route'


const headers = { 'Cache-Control': 'private, no-store' }

/** The suggestions already handed over (an execution exists), by id: the list leaves them out of its groups. */
async function startedSuggestions(userId: string, ids: string[]) {
  const executions = ids.length ? (await pool.query('SELECT "suggestionId",status,"runId","subagentId" FROM suggestion_executions WHERE "ownerId"=$1 AND "suggestionId"=ANY($2::uuid[])', [userId, ids])).rows : []
  return new Map(executions.map(row => [row.suggestionId as string, row]))
}

/** An explicit refresh may deliver a missing daily briefing. List reads and
 * prefetches only return already-visible items. */
async function refreshSuggestions(request: Request, user: ApiSession['user']) {
  afterJob('after:composio-triggers', async () => {
    try { await ensureComposioTriggers(user.id) }
    catch (error) { console.error('Composio trigger check failed', error instanceof Error ? error.name : 'unknown') }
  })
  const params = new URL(request.url).searchParams
  const browserTimeZone = params.get('tz')
  if (browserTimeZone) {
    afterJob('after:record-time-zone', async () => {
      try { await recordTimeZone(user.id, browserTimeZone) }
      catch (error) { console.error('Time zone could not be saved', error instanceof Error ? error.name : 'unknown') }
    })
  }
  const locale = params.get('locale')
  if (locale && (ACTION_LOCALES as readonly string[]).includes(locale)) {
    afterJob('after:remember-locale', async () => {
      try { await rememberLocale(user.id, locale as ActionLocale) }
      catch (error) { console.error('Remembering the locale failed', error instanceof Error ? error.name : 'unknown') }
    })
  }
  // A zone picked in Settings wins over what this browser or IP reports.
  const timeZone = await manualTimeZone(user.id) ?? browserTimeZone ?? request.headers.get('x-vercel-ip-timezone')
  await todaysBriefing(user.id, timeZone)
  return new Response(null, { status: 204, headers })
}

async function handleGET(request: Request, user: ApiSession['user']) {
  const items = await listSuggestions(user.id)
  const execution = await startedSuggestions(user.id, items.map(item => item.id))
  if (new URL(request.url).searchParams.get('count') === '1') {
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

export const POST = defineRoute<'session', 'none'>(
  {
    route: '/api/suggestions',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    write: true,
  },
  async ({ request, user }) => refreshSuggestions(request, user),
)

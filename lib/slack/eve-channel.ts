import {
  slackChannel,
  type SlackChannel,
  type SlackChannelConfig,
  type SlackInboundMessageContext,
  type SlackMessage,
} from 'eve/channels/slack'
import type { RouteHandlerArgs } from 'eve/channels'
import type { SlackChannelState } from 'eve/channels/slack'
import { signedCoordinates, signedRevocation } from './installed-routing'
import { activeSlackGrant, slackRequest } from './channel-scope'
import { nativeSlackToken, type SlackGrantScope } from './channel-grant'
import { safeErrorSummary } from '../primitives/cleanup'
import type { SlackBinding } from './installation-store'
import { validSlackSignature } from './webhook'
import type { SlackScope } from './eve-ambient'
import { runtimeEnv, type EnvMap } from '../env/server'
import { slackBotAlias } from '../bot-settings'
import type { SlackThreadKey } from './thread-bots'

async function shouldJoinAmbient(
  join: (scope: SlackScope, text: string) => Promise<boolean>,
  scope: SlackScope,
  text: string,
): Promise<boolean> {
  try {
    return await join(scope, text)
  } catch (error) {
    console.warn('[slack] ambient channel join check failed', safeErrorSummary(error))
    return false
  }
}

const GUIDANCE =
  'Reply only in this Slack thread. Do not use or disclose the private Mikka chat, personal memories or unrelated integration content. Use ordinary titles and ids; Slack does not render Mikka source chips. If this message is not intended for you or you cannot add useful help, call no_reply. A dispatched task completes separately; do not promise automatic Slack completion updates.'

export interface SlackChannelDependencies {
  env?: () => EnvMap
  /**
   * `route.alias` is a message's `bot=<alias>` (lib/bot-settings.ts slackBotAlias): one of the sender's own Bots answers
   * instead of their Coordinator, and the Slack thread `route.thread` remembers it for its later replies.
   */
  resolveScope?: (ownerId: string, workspaceId: string | null, route?: SlackRoute) => Promise<SlackScope>
  shouldJoin?: (scope: SlackScope, text: string) => Promise<boolean>
  api?: SlackChannelConfig['api']
  binding?: (app: string, team: string, sender: string) => Promise<SlackBinding | null>
  token?: (scope: SlackGrantScope) => Promise<string>
  memberRemoved?: (app: string, team: string, member: string, eventAt: number) => Promise<void>
  revoked?: (app: string, team: string, bot: string | null, eventAt: number) => Promise<void>
  recordSource?: (scope: SlackScope, message: SlackMessage) => Promise<string>
}

interface SlackRoute { alias?: string | null; thread?: SlackThreadKey | null }

async function defaultScope(ownerId: string, workspaceId: string | null, route: SlackRoute = {}): Promise<SlackScope> {
  const [{ coordinatorBot }, { requireTaskWorkspace }] = await Promise.all([
    import('../coordinator/coordinator-bot'),
    import('../task-workspace'),
  ])
  const bot = await coordinatorBot(ownerId, workspaceId)
  await requireTaskWorkspace(ownerId, bot.workspaceId)
  if (!route.alias && !route.thread) return { ownerId, ...bot }
  const [{ pool }, threads] = await Promise.all([import('../db'), import('./thread-bots')])
  if (route.alias) {
    // Only the sender's own live Bot in this workspace: a Bot runs on its owner's resources.
    const {
      rows: [named],
    } = await pool.query<{ id: string }>(
      'SELECT id FROM bots WHERE "workspaceId"=$1 AND "ownerId"=$2 AND alias=$3 AND "archivedAt" IS NULL',
      [bot.workspaceId, ownerId, route.alias],
    )
    if (named) {
      if (route.thread) await threads.rememberSlackThreadBot(pool, route.thread, ownerId, named.id)
      return { ownerId, botId: named.id, workspaceId: bot.workspaceId, routed: true }
    }
  }
  // A reply in a thread `bot=<alias>` started stays with that Bot without naming it again.
  const remembered = route.thread ? await threads.slackThreadBot(pool, route.thread, ownerId, bot.workspaceId) : null
  if (remembered) return { ownerId, botId: remembered, workspaceId: bot.workspaceId, routed: true }
  return { ownerId, ...bot }
}

const authFor = (grant: SlackGrantScope) => ({
  authenticator: 'mikka',
  principalType: 'user',
  principalId: grant.ownerId,
  attributes: {
    botId: grant.botId,
    workspaceId: grant.workspaceId,
    surface: 'slack',
    slackUserId: grant.slackUserId,
    teamId: grant.teamId,
    installationId: grant.installationId,
    linkId: grant.linkId,
  },
})

/**
 * 自动化 Slack triggers run in the app, next to the automations (decision 2026-11-15-2010): a signed event callback is
 * passed on with Slack's own body and signature headers, and the app checks the signature again. Slack wants an answer
 * within 3 seconds, so the hand-off waits at most 1.5 and never holds up the chat; the app takes each event ID once.
 */
async function forwardToAutomations(url: string | undefined, payload: unknown, raw: string, headers: Headers) {
  if (!url || !payload || typeof payload !== 'object' || (payload as { type?: unknown }).type !== 'event_callback') return
  const forwarded = new Headers({ 'content-type': 'application/json' })
  for (const name of ['x-slack-request-timestamp', 'x-slack-signature']) forwarded.set(name, headers.get(name) ?? '')
  try {
    const answer = await fetch(url, { method: 'POST', headers: forwarded, body: raw, signal: AbortSignal.timeout(1_500) })
    if (!answer.ok) console.error('slack_automations_handoff_refused', answer.status)
  } catch { console.error('slack_automations_handoff_failed') }
}

interface ResolvedSlackDependencies {
  env: () => EnvMap
  resolveScope: (ownerId: string, workspaceId: string | null, route?: SlackRoute) => Promise<SlackScope>
  binding: (app: string, team: string, sender: string) => Promise<SlackBinding | null>
  revoked: (app: string, team: string, bot: string | null, eventAt: number) => Promise<void>
  memberRemoved: (app: string, team: string, member: string, eventAt: number) => Promise<void>
  token: (scope: SlackGrantScope) => Promise<string>
  join: (scope: SlackScope, text: string) => Promise<boolean>
  recordSource: (scope: SlackScope, message: SlackMessage) => Promise<string>
}

type SlackHttpRoute = Exclude<SlackChannel['routes'][number], { transport: 'websocket' }>

function resolveSlackDependencies(dependencies: SlackChannelDependencies): ResolvedSlackDependencies {
  return {
    env: dependencies.env ?? runtimeEnv,
    resolveScope: dependencies.resolveScope ?? defaultScope,
    binding:
      dependencies.binding ??
      (async (app, team, sender) => {
        const [{ pool }, { signedSender }] = await Promise.all([import('../db'), import('./installation-store')])
        return signedSender(pool, app, team, sender)
      }),
    revoked:
      dependencies.revoked ??
      (async (app, team, bot, eventAt) => {
        const [{ pool }, { providerRevoked }] = await Promise.all([import('../db'), import('./installation-store')])
        await providerRevoked(pool, app, team, bot, eventAt)
      }),
    memberRemoved:
      dependencies.memberRemoved ??
      (async (app, team, member, eventAt) => {
        const [{ pool }, { providerMemberRemoved }] = await Promise.all([import('../db'), import('./installation-store')])
        await providerMemberRemoved(pool, app, team, member, eventAt)
      }),
    token: dependencies.token ?? nativeSlackToken,
    join:
      dependencies.shouldJoin ?? (async (scope, text) => (await import('./eve-ambient')).shouldJoinSlack(scope, text)),
    recordSource:
      dependencies.recordSource ??
      (async (scope, message) => (await import('./eve-source')).recordSlackSource(scope, message)),
  }
}

function matchesSlackGrant(binding: SlackBinding | null | undefined, grant: SlackGrantScope): binding is SlackBinding {
  return Boolean(
    binding &&
      binding.ownerId === grant.ownerId &&
      binding.workspaceId === grant.workspaceId &&
      binding.linkId === grant.linkId &&
      binding.installationId === grant.installationId,
  )
}

async function handleSlackMessage(
  deps: ResolvedSlackDependencies,
  ctx: SlackInboundMessageContext,
  message: SlackMessage,
) {
  const grant = slackRequest.getStore(),
    user = message.author,
    app = deps.env().SLACK_APP_ID
  if (
    !grant ||
    !app ||
    !user ||
    user.isBot !== false ||
    user.userId !== grant.slackUserId ||
    message.teamId !== grant.teamId ||
    ctx.edit
  )
    return null
  const latest = await deps.binding(app, grant.teamId, grant.slackUserId)
  if (!matchesSlackGrant(latest, grant)) return null
  const scope = await deps.resolveScope(grant.ownerId, grant.workspaceId, {
    alias: slackBotAlias(message.text),
    thread: message.threadTs ? { linkId: grant.linkId, channelId: message.channelId, threadTs: message.threadTs } : null,
  })
  if (scope.botId !== grant.botId || scope.workspaceId !== grant.workspaceId) return null
  const admit = async (ambient = false) => ({
    auth: {
      ...authFor(grant),
      attributes: { ...authFor(grant).attributes, sourceEventId: await deps.recordSource(scope, message) },
    },
    ...(ambient ? { status: 'deferred' as const } : {}),
    guidance: GUIDANCE,
  })
  if (ctx.isBotMentioned() || message.raw.channel_type === 'im') return admit()
  if (!latest.watched.includes(message.channelId)) return null
  return (await shouldJoinAmbient(deps.join, scope, message.text)) ? admit(true) : null
}

async function handleSlackAnswers(deps: ResolvedSlackDependencies, teamId: string | undefined, userId: string) {
  const grant = slackRequest.getStore()
  if (!grant || userId !== grant.slackUserId || teamId !== grant.teamId) return null
  const app = deps.env().SLACK_APP_ID
  const fresh = app ? await deps.binding(app, grant.teamId, grant.slackUserId) : null
  if (!matchesSlackGrant(fresh, grant)) return null
  await deps.resolveScope(grant.ownerId, grant.workspaceId)
  return { auth: authFor(grant) }
}

async function parseSignedSlackPayload(
  request: Request,
  signingSecret: string | undefined,
): Promise<{ response: Response } | { raw: string; payload: unknown }> {
  if (!signingSecret) return { response: new Response('Slack is not configured', { status: 503 }) }
  const raw = await request.clone().text()
  if (
    !validSlackSignature(
      raw,
      request.headers.get('x-slack-request-timestamp'),
      request.headers.get('x-slack-signature'),
      signingSecret,
    )
  )
    return { response: new Response('Invalid signature', { status: 401 }) }
  let payload: unknown
  try {
    payload = request.headers.get('content-type')?.includes('application/x-www-form-urlencoded')
      ? JSON.parse(new URLSearchParams(raw).get('payload') ?? 'null')
      : JSON.parse(raw)
  } catch {
    return { response: new Response('Invalid JSON', { status: 400 }) }
  }
  if (
    payload &&
    typeof payload === 'object' &&
    'type' in payload &&
    payload.type === 'url_verification' &&
    'challenge' in payload &&
    typeof payload.challenge === 'string'
  )
    return { response: Response.json({ challenge: payload.challenge }) }
  return { raw, payload }
}

async function handleSlackRouteRequest(
  deps: ResolvedSlackDependencies,
  route: SlackHttpRoute,
  request: Request,
  args: RouteHandlerArgs<SlackChannelState>,
): Promise<Response> {
  const channelEnv = deps.env()
  const parsed = await parseSignedSlackPayload(request, channelEnv.SLACK_SIGNING_SECRET)
  if ('response' in parsed) return parsed.response
  const app = channelEnv.SLACK_APP_ID
  if (!app) return new Response(null, { status: 503 })
  await forwardToAutomations(channelEnv.SLACK_AUTOMATIONS_FORWARD_URL, parsed.payload, parsed.raw, request.headers)
  const removal = signedRevocation(app, parsed.payload)
  if (removal) {
    if (removal.member) await deps.memberRemoved(app, removal.team, removal.member, removal.eventAt)
    else for (const bot of removal.bots ?? [null]) await deps.revoked(app, removal.team, bot, removal.eventAt)
    return new Response(null, { status: 204 })
  }
  const identity = signedCoordinates(app, parsed.payload)
  if (!identity) return new Response(null, { status: 204 })
  const installed = await deps.binding(app, identity.team, identity.sender)
  if (
    !installed ||
    installed.teamId !== identity.team ||
    installed.slackUserId !== identity.sender ||
    installed.botUserId === identity.sender ||
    identity.botUsers.some((id) => id !== installed.botUserId)
  )
    return new Response(null, { status: 204 })
  let scope: SlackScope
  try {
    scope = await deps.resolveScope(installed.ownerId, installed.workspaceId, {
      alias: slackBotAlias(identity.text),
      thread: identity.threadTs
        ? { linkId: installed.linkId, channelId: identity.channel, threadTs: identity.threadTs }
        : null,
    })
  } catch (error) {
    if (error instanceof Error && ['workspaceAccessDenied', 'botNotFound'].includes(error.message))
      return new Response(null, { status: 204 })
    throw error
  }
  if (scope.workspaceId !== installed.workspaceId || scope.ownerId !== installed.ownerId)
    return new Response(null, { status: 204 })
  const grant: SlackGrantScope = {
    ownerId: scope.ownerId,
    botId: scope.botId,
    workspaceId: scope.workspaceId,
    surface: 'slack',
    installationId: installed.installationId,
    linkId: installed.linkId,
    teamId: installed.teamId,
    slackUserId: installed.slackUserId,
  }
  // A Bot named by alias (or by its thread) keeps its own session; the Coordinator's address is unchanged.
  const addressFor = (address: string) =>
    JSON.stringify(
      scope.routed
        ? [scope.ownerId, scope.workspaceId, grant.linkId, address, scope.botId]
        : [scope.ownerId, scope.workspaceId, grant.linkId, address],
    )
  const scoped: RouteHandlerArgs<SlackChannelState> = {
    ...args,
    from(address) {
      const source = args.from(addressFor(address))
      return {
        ...source,
        send: (message, options) =>
          source.send(message, {
            ...options,
            ...(identity.eventId ? { idempotencyKey: `slack:${identity.team}:${identity.eventId}` } : {}),
          }),
      }
    },
    resolveSession: (address) => args.resolveSession(addressFor(address)),
  }
  return slackRequest.run(grant, () => route.handler(request, scoped))
}

/** Slack's signed envelope selects the installation; Mikka authorizes the human, and Eve owns delivery. */
export function createMikkaSlackChannel(dependencies: SlackChannelDependencies = {}): SlackChannel {
  const deps = resolveSlackDependencies(dependencies)
  const native = slackChannel({
    ...(dependencies.api ? { api: dependencies.api } : {}),
    credentials: {
      async botToken({ teamId }) {
        const grant = activeSlackGrant()
        if (!grant || !teamId || teamId !== grant.teamId) throw new Error('slackInstallNotAuthorized')
        return deps.token(grant)
      },
      webhookVerifier(request, body) {
        const signing = deps.env().SLACK_SIGNING_SECRET
        if (
          !signing ||
          !validSlackSignature(
            body,
            request.headers.get('x-slack-request-timestamp'),
            request.headers.get('x-slack-signature'),
            signing,
          )
        )
          throw new Error('slackSignatureInvalid')
        return true
      },
    },
    botName: 'Mikka',
    turnPolicy: 'queue',
    uploadPolicy: 'disabled',
    // Only this authorized Slack thread is imported. Web/private Mikka transcripts never enter it.
    threadContext: { since: 'last-agent-reply' },
    onMessage: (ctx, message) => handleSlackMessage(deps, ctx, message),
    onAnswers: (ctx, submission) => handleSlackAnswers(deps, ctx.slack.teamId, submission.user.id),
  })
  return {
    ...native,
    routes: native.routes.map((route) =>
      route.transport === 'websocket'
        ? route
        : {
            ...route,
            handler: (request, args) => handleSlackRouteRequest(deps, route, request, args),
          },
    ),
  }
}

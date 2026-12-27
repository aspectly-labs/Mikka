import { eveChannel, type EveAuthResult } from 'eve/channels/eve'
import { HttpError } from 'eve/channels/auth'
import { POST, type RouteHandlerArgs, type HttpRouteDefinition } from 'eve/channels'
import { z } from 'zod'
import { ActionFailureError } from '../action-error'
import { PersonalSubmissionBodyError, readPersonalSubmissionBody } from '../coordinator/submission-body'
import { SubmissionConflictError } from '../coordinator/record-submission'
import { authenticateEveRequest, internalEveRequestScope, isRevokedEveScopeError, verifyActiveEveScope } from './auth'
import { assertSessionScope, conversationAddress, eveEventAuth, registerSession, scopeFromAuth, scopeAuth, type EveScope } from './scope'
import { priorHistory } from './history'
import { withSessionControlDelivery } from '@mikka/protocol/node-session-control-delivery'
import { forwardEveRequest } from './forward-request'
import { eveFactoryAttemptsRoute } from './factory/channel'
import { eveGoalAuth } from './goal-auth'
import { eveGoalRoutes } from './goal-channel'

const body = z.object({ message: z.unknown().optional(), operationId: z.string().optional(), clientContext: z.unknown().optional() }).passthrough()
const capturedScope = z.object({
  expectedOwnerId: z.string().min(1).max(256).optional(),
  expectedWorkspaceId: z.uuid().transform(value => value.toLowerCase()).optional(),
})

async function readSessionBody(request: Request, allowEmpty: boolean) {
  try { return body.parse(request.body ? await readPersonalSubmissionBody(request, allowEmpty) : {}) }
  catch (error) {
    if (error instanceof PersonalSubmissionBodyError || error instanceof z.ZodError) {
      return Response.json({ ok: false, error: 'messageRequired' }, { status: error instanceof PersonalSubmissionBodyError ? error.status : 400 })
    }
    throw error
  }
}

async function sessionFor(args: RouteHandlerArgs, scope: EveScope) {
  const result = await args.from(conversationAddress(scope)).create({ auth: scopeAuth(scope), history: await priorHistory(scope) })
  return result.session
}

const ingressReplies = new WeakMap<Request, Response>()
const steeringRequests = new WeakSet<Request>()
const goalSessions = new WeakMap<Request, () => Promise<boolean>>()

function prepareSubmitRequest(
  request: Request, targetUrl: string | URL, payload: Record<string, unknown>,
  args: RouteHandlerArgs, scope: EveScope, sessionId: string,
) {
  const submission = request.headers.get('x-mikka-submission-id')
  if (submission) payload.idempotencyKey = z.uuid().parse(submission).toLowerCase()
  const forwarded = forwardEveRequest(request, targetUrl, JSON.stringify(payload))
  if (payload.turnPolicy === 'steer') steeringRequests.add(forwarded)
  if (!internalEveRequestScope(request)) {
    goalSessions.set(forwarded, async () => (await args.resolveSession(conversationAddress(scope)))?.id === sessionId)
  }
  return forwarded
}

function eveEventsRoute() {
  return POST('/eve/v1/mikka/events', async (request, args) => {
    const internal = internalEveRequestScope(request)
    const scope = internal ? await verifyActiveEveScope(internal) : null
    if (!scope) return Response.json({ ok: false, error: 'authRequired' }, { status: 401 })
    const input = z.object({ eventId: z.uuid() }).strict().parse(await request.json())
    const [{ deliverEveEvent, markEventAccepted }, { pool }, { recoverEveGoalStart, blockUnstartedEveGoal }] = await Promise.all([
      import('./submission'), import('../db'), import('./goal-store'),
    ])
    const event = (await pool.query<{ scheduled: boolean }>(
      `SELECT coalesce(payload->>'source' = 'schedule_due', false) AS scheduled FROM coordinator_events WHERE id=$1 AND "userId"=$2 AND "botId"=$3`,
      [input.eventId, scope.ownerId, scope.botId],
    )).rows[0]
    if (!event) return Response.json({ ok: false, error: 'notFound' }, { status: 404 })
    const goal = await recoverEveGoalStart(scope, input.eventId)
    const originalSession = goal ? await args.resolveSession(conversationAddress(scope)) : undefined
    if (goal && originalSession?.id !== goal.sessionId) {
      await blockUnstartedEveGoal(scope, goal.sessionId, goal.authority)
      await markEventAccepted(scope, input.eventId)
      return Response.json({ ok: true, sessionId: goal.sessionId, deliveryId: '' })
    }
    const session = originalSession ?? (event.scheduled
      ? (await args.from(conversationAddress(scope) + ':schedule:' + input.eventId).create({ auth: scopeAuth(scope) })).session
      : await sessionFor(args, scope))
    try { await registerSession(scope, session.id) }
    catch (error) {
      if (isRevokedEveScopeError(error)) return Response.json({ ok: false, error: 'authRequired' }, { status: 401 })
      throw error
    }
    return Response.json({ ok: true, ...await deliverEveEvent(scope, session, input.eventId, goal) })
  })
}

type EveMessageCtx = Parameters<NonNullable<Parameters<typeof eveChannel>[0]['onMessage']>>[0]
type EveMessageInput = Parameters<NonNullable<Parameters<typeof eveChannel>[0]['onMessage']>>[1]

async function handleEveMessage(ctx: EveMessageCtx, message: EveMessageInput) {
  const scope = scopeFromAuth(ctx.eve.caller)
  const { acceptEveMessage } = await import('./submission')
  const accepted = await acceptEveMessage(scope, message, ctx.eve.clientContext, ctx.eve.request,
    steeringRequests.has(ctx.eve.request) ? 'steer' : undefined, ctx.eve.sessionId, goalSessions.get(ctx.eve.request)).catch(error => {
    const code = error instanceof SubmissionConflictError ? 'submissionConflict' : error instanceof ActionFailureError ? error.code : undefined
    if (code === 'messageRequired' || code === 'validationGeneric') throw new HttpError(400, { code, message: code })
    if (code === 'submissionConflict' || code === 'threadDeliveryUnavailable' || code === 'threadReplaced' ||
      (code === 'accessChangeConfirmationRequired' && error instanceof ActionFailureError && error.confirmable)) {
      throw new HttpError(409, { code, message: code })
    }
    throw error
  })
  if (accepted.planReceipt) {
    const { sessionId, deliveryId } = accepted.planReceipt
    ingressReplies.set(ctx.eve.request, Response.json({ ok: true, sessionId, deliveryId }, {
      status: 202, headers: { 'cache-control': 'no-store', 'x-eve-session-id': sessionId },
    }))
    throw new HttpError(409)
  }
  const restored = scope.surface === 'web' && await (await import('../coordinator/turn-revisions')).claimRevisionImport((await import('../db')).pool, { userId: scope.ownerId, botId: scope.botId })
  const auth = accepted.goalStart ? eveGoalAuth(scope, accepted.goalStart) : eveEventAuth(scope, accepted.eventId, accepted.planMode)
  return { auth, context: accepted.context, clientContext: [], ...(restored ? { history: await priorHistory(scope) } : {}) }
}

/** Keep eve's protocol, changing only ownership, prior history and product ingress. */
export function mikkaEveChannel() {
  const verifiedRequests = new WeakMap<Request, EveAuthResult>()
  async function admit(request: Request, auth: EveAuthResult, deliver: () => Response | Promise<Response>) {
    verifiedRequests.set(request, auth)
    try { const response = await deliver(); return ingressReplies.get(request) ?? response }
    catch (error) { const reply = ingressReplies.get(request); if (reply) return reply; throw error }
    finally { verifiedRequests.delete(request); ingressReplies.delete(request); goalSessions.delete(request) }
  }
  const base = eveChannel({
    auth: request => verifiedRequests.get(request) ?? authenticateEveRequest(request),
    turnPolicy: 'queue', audience: 'private', onMessage: handleEveMessage,
  })
  const follow = base.routes.find(route => route.transport !== 'websocket' && route.method === 'POST' && route.path === '/eve/v1/session/:sessionId') as HttpRouteDefinition | undefined
  if (!follow) throw new Error('eveProtocolUnavailable')
  return { ...base, routes: [
    ...base.routes.map(route => route.transport === 'websocket' || !route.path.startsWith('/eve/v1/session') ? route : {
      ...route,
      async handler(request: Request, args: RouteHandlerArgs) {
        const isCreate = route.method === 'POST' && route.path === '/eve/v1/session'
        const isSubmit = isCreate || (route.method === 'POST' && route.path === '/eve/v1/session/:sessionId')
        let input: z.infer<typeof body> = {}, bodyRefusal: Response | undefined
        const auth = await authenticateEveRequest(request, isSubmit ? async () => {
          const parsed = await readSessionBody(request, isCreate)
          if (parsed instanceof Response) { bodyRefusal = parsed; return null }
          input = parsed
          if (parsed.message === undefined) return {}
          const expected = capturedScope.safeParse(parsed.clientContext ?? {})
          if (!expected.success) { bodyRefusal = Response.json({ ok: false, error: 'validationGeneric' }, { status: 400 }); return null }
          return expected.data
        } : undefined)
        if (bodyRefusal) return bodyRefusal
        if (!auth) return Response.json({ ok: false, error: 'authRequired' }, { status: 401 })
        const scope = scopeFromAuth(auth)
        if (isCreate) {
          const session = await sessionFor(args, scope)
          try { await registerSession(scope, session.id) }
          catch (error) {
            if (isRevokedEveScopeError(error)) return Response.json({ ok: false, error: 'authRequired' }, { status: 401 })
            throw error
          }
          if (input.message === undefined) return Response.json({ ok: true, sessionId: session.id })
          const { operationId: _operation, ...payload } = input
          const url = new URL(request.url); url.pathname = `/eve/v1/session/${session.id}`
          const forwarded = prepareSubmitRequest(request, url, payload, args, scope, session.id)
          const response = await admit(forwarded, auth, () => follow.handler(forwarded, { ...args, params: { sessionId: session.id } }))
          if (response.ok) await (await import('./submission')).commitEveIngress(forwarded, session.id, response)
          return response
        }
        const sessionId = args.params.sessionId ?? args.params.parentSessionId
        if (!sessionId) return Response.json({ ok: false, error: 'notFound' }, { status: 404 })
        try { await assertSessionScope(scope, sessionId) }
        catch (error) {
          if (error instanceof Error && ['notFound', 'botNotFound', 'workspaceAccessDenied'].includes(error.message)) {
            return Response.json({ ok: false, error: 'notFound' }, { status: 404 })
          }
          throw error
        }
        let forwarded = request, streamAfter = 0
        if (request.method === 'GET' && route.path.endsWith('/stream')) {
          const url = new URL(request.url)
          const parsed = z.coerce.number().int().safeParse(url.searchParams.get('startIndex') ?? 0)
          if (!parsed.success) return Response.json({ ok: false, error: 'validationGeneric' }, { status: 400 })
          streamAfter = Math.max(0, parsed.data)
          url.searchParams.set('startIndex', '0')
          forwarded = forwardEveRequest(request, url)
        }
        if (request.method === 'POST' && route.path === '/eve/v1/session/:sessionId') {
          forwarded = prepareSubmitRequest(request, request.url, input, args, scope, sessionId)
        }
        if (request.method === 'POST' && /\/(cancel|clear|end|reset)$/.test(route.path)) {
          let turnId: string | undefined
          if (route.path.endsWith('/cancel') && request.body) {
            const raw = await request.clone().text()
            if (raw.trim()) {
              try {
                const control = JSON.parse(raw) as { turnId?: unknown } | null
                turnId = typeof control?.turnId === 'string' ? control.turnId : undefined
              } catch { return Response.json({ ok: false, error: 'validationGeneric' }, { status: 400 }) }
            }
          }
          await (await import('./goal-store')).stopEveBotGoals(scope, sessionId, undefined, turnId)
        }
        const response = await admit(forwarded, auth, () => withSessionControlDelivery(route, sessionId, () => route.handler(forwarded, args)))
        if (response.ok) await (await import('./submission')).commitEveIngress(forwarded, sessionId, response)
        if (response.ok && response.body && request.method === 'GET' && route.path.endsWith('/stream')) {
          const [{ credentialChatFingerprints }, { maskEveStream }] = await Promise.all([import('../credentials/chat-guard'), import('./stream-mask')])
          const projection = maskEveStream(scope.ownerId, await credentialChatFingerprints(scope.ownerId), streamAfter)
          return new Response(response.body.pipeThrough(projection), { status: response.status, headers: response.headers })
        }
        return response
      },
    }),
    ...eveGoalRoutes,
    eveEventsRoute(),
    eveFactoryAttemptsRoute(),
  ] }
}

import type { RouteHandlerArgs } from 'eve/channels'
import { deliveries, emptySessionView, foldEvents, parts, session as readSession, turn } from 'eve/events'
import { z } from 'zod'
import { deliverAuthorizedSessionControl } from '@mikka/protocol/node-session-control-delivery'
import { internalEveRequestScope } from '../auth'
import { deviceForeman } from './device'
import { foremanInput, foremanReply, foremanRequest, type ThreadForemanInput } from './contract'
import { foremanAddress, foremanAuth, foremanIssuer, foremanResult, matchesForemanDelivery } from './session'

type Session = NonNullable<Awaited<ReturnType<RouteHandlerArgs['resolveSession']>>>
type Host = typeof import('./host').foremanHost

// A terminal Eve turn can outlive a failed callback to the app. On explicit
// retry only, recover its committed reply from this same bound session.
async function recover(session: Session, input: ThreadForemanInput, signal: AbortSignal, host: Host) {
  const events = []
  for await (const event of session.stream({ follow: false, signal })) events.push(event)
  signal.throwIfAborted()
  const view = foldEvents(emptySessionView(), events)
  const receipt = deliveries(view).find(item => matchesForemanDelivery(input, item))
  if (!receipt?.turnId) return false
  const outcome = turn(view, receipt.turnId)?.outcome
  if (!outcome) return false
  const results = parts(view, { turnId: receipt.turnId, kind: 'result' })
  const result = foremanResult(readSession(view).outcome === 'failed' ? 'failed' : outcome, results.map(part => part.value))
  await host.finishForemanTurn(input, session.id, result)
  return true
}

// A delayed Stop must never cancel a later request in this same conversation.
async function stop(session: Session, input: ThreadForemanInput, signal: AbortSignal) {
  let deliveryId: string | undefined, turnId: string | undefined
  for await (const event of session.stream({ follow: false, signal })) {
    if (event.type === 'delivery.admitted' && matchesForemanDelivery(input, event.data)) deliveryId ??= event.data.deliveryId
    if (deliveryId && event.type === 'turn.started' && 'deliveryId' in event.data.cause && event.data.cause.deliveryId === deliveryId)
      turnId = event.data.turnId
    if (event.type === 'turn.settled' && event.data.turnId === turnId) turnId = undefined
  }
  if (turnId) await deliverAuthorizedSessionControl(session.id, () => session.cancel({ turnId, auth: foremanAuth(input) }))
}

/** The signed scope selects the principal. Only the application can supply
 * the message, frozen runtime and allowed active attempt for this thread. */
export async function handleForemanRequest(request: Request, args: RouteHandlerArgs, host: Host) {
  const scope = internalEveRequestScope(request)
  if (scope?.surface !== 'factory') return new Response(null, { status: 401 })
  let body: unknown
  try { body = await request.json() }
  catch { return new Response(null, { status: 400 }) }
  const parsed = foremanRequest.safeParse(body)
  if (!parsed.success) return new Response(null, { status: 400 })
  const { operation, threadId, attemptId } = parsed.data
  const input = foremanInput.parse({ ownerId: scope.ownerId, workspaceId: scope.workspaceId, botId: scope.botId, threadId, attemptId })
  try {
    const address = foremanAddress(input)
    const current = await args.resolveSession(address)
    const turn = await host.readForemanTurn(input, current?.id ?? null)
    if (turn.sessionId && current?.id !== turn.sessionId) return new Response(null, { status: 409 })
    if (operation === 'start' && current && turn.sessionId && await recover(current, input, request.signal, host))
      return new Response(null, { status: 202 })
    const auth = foremanAuth(input)
    const session = current ?? (operation === 'start' ? (await args.from(address).create({ auth })).session : undefined)
    if (session && operation === 'start') {
      await host.bindForemanSession(input, session.id)
      const message = turn.previousWork
        ? JSON.stringify({ previousWork: turn.previousWork, userMessage: turn.message })
        : turn.message
      const delivery = await session.send(message, {
        auth, turnPolicy: 'queue', idempotencyKey: foremanIssuer(input),
        outputSchema: z.toJSONSchema(foremanReply) as Parameters<Session['send']>[1]['outputSchema'],
      })
      // A one-job peer shuts down after the final commit has reached its
      // local Workflow store. The long-lived app service accepts asynchronously.
      if (deviceForeman()) await delivery.result({ signal: request.signal })
    } else if (session) await stop(session, input, request.signal)
    return new Response(null, { status: 202 })
  } catch {
    // Neither the admissibility of a thread nor a service error is public.
    return new Response(null, { status: 409 })
  }
}

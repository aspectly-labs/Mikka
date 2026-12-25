import { GET, POST, type RouteHandlerArgs } from 'eve/channels'
import { botGoalControlSchema, type BotGoalRead } from '@mikka/protocol/run'
import { ActionFailureError } from '../action-error'
import { authenticateEveRequest, internalEveRequestScope, isRevokedEveScopeError } from './auth'
import { eveGoalAuth } from './goal-auth'
import { assertSessionScope, conversationAddress, scopeFromAuth } from './scope'
import { deliverAuthorizedSessionControl } from '@mikka/protocol/node-session-control-delivery'

const path = '/eve/v1/mikka/goals'
const controlPath = path + '/:sessionId'

async function goalSession(request: Request, args: RouteHandlerArgs) {
  if (internalEveRequestScope(request)) return null
  const auth = await authenticateEveRequest(request)
  if (!auth) return null
  const scope = scopeFromAuth(auth)
  if (scope.surface !== 'web') return null
  const session = await args.resolveSession(conversationAddress(scope))
  if (session) {
    try {
      await assertSessionScope(scope, session.id)
    } catch (error) {
      if (isRevokedEveScopeError(error) || (error instanceof Error && error.message === 'notFound')) return null
      throw error
    }
  }
  return { scope, session }
}

function visibleGoal(goal: Awaited<ReturnType<typeof import('./goal-store').readEveBotGoal>>): BotGoalRead['goal'] {
  return goal && goal.status !== 'cleared' ? { id: goal.id, objective: goal.objective, status: goal.status, generation: goal.generation } : null
}

export const eveGoalRoutes = [
  GET(path, async (request, args) => {
    const target = await goalSession(request, args)
    if (!target) return Response.json({ error: 'notFound' }, { status: 404 })
    if (!target.session) return Response.json({ goal: null, sessionId: null })
    const { db } = await import('../db')
    const { scope, session } = target
    const { readEveBotGoal, readEveGoalRetryControl } = await import('./goal-store')
    const goal = await readEveBotGoal(db, scope, session.id)
    const retryControl = await readEveGoalRetryControl(db, scope, session.id, goal)
    return Response.json({ goal: visibleGoal(goal), sessionId: session.id, retryControl })
  }),
  POST(controlPath, async (request, args) => {
    const target = await goalSession(request, args)
    if (!target?.session || target.session.id !== args.params.sessionId) {
      return Response.json({ error: 'notFound' }, { status: 404 })
    }
    // boundary-fallback: malformed JSON body degrades to null so schema check returns 400 validationGeneric
    const input = botGoalControlSchema.safeParse(await request.json().catch(() => null))
    if (!input.success) return Response.json({ error: 'validationGeneric' }, { status: 400 })
    const { scope, session } = target
    const { recordEveGoalControl } = await import('./goal-store')
    try {
      const command = await recordEveGoalControl(scope, { ...input.data, sessionId: session.id })
      if (command.cancelTurnId) {
        const turnId = command.cancelTurnId
        await deliverAuthorizedSessionControl(session.id, () => session.cancel({ turnId }))
      }
      if (command.resume) {
        try {
          await session.send('Resume work on the active Goal.', {
            auth: eveGoalAuth(scope, command.resume),
            idempotencyKey: `mikka-goal-resume:${input.data.operationId}`,
            turnPolicy: 'queue',
          })
        } catch (cause) {
          // Eve may have accepted the delivery before the acknowledgment was lost.
          // Its settlement hook handles definitive failures. Until then, replay the same operation.
          throw new Error('botGoalUnavailable', { cause })
        }
      }
      return Response.json({ goal: visibleGoal(command.goal), sessionId: session.id })
    } catch (error) {
      if (error instanceof ActionFailureError && error.code === 'submissionConflict') {
        return Response.json({ error: error.code }, { status: 409 })
      }
      throw error
    }
  }),
]

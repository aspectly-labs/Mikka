import { defineDynamic, defineTool } from 'eve/tools'
import { z } from 'zod'
import { scopeFromAuth } from '../../../../lib/eve/scope'
import { turnRequest } from '../../../../lib/eve/runtime'
import { codexGoalSchema } from '@mikka/protocol/run'

const reportGoalResult = defineTool({
  description: 'Record that the active Goal is verified complete or blocked. Give the evidence or blocker in your reply.',
  inputSchema: z.object({ result: z.enum(['complete', 'blocked']), evidence: codexGoalSchema.shape.objective }).strict(),
  async execute({ result, evidence }, ctx) {
    const goal = turnRequest.get().goal
    if (!goal || ctx.session.parent) return { recorded: false }
    const scope = scopeFromAuth(ctx.session.auth.current)
    const { assertCredentialSafeChat } = await import('../../../../lib/credentials/chat-guard')
    await assertCredentialSafeChat(scope.ownerId, evidence)
    const { recordEveGoalResult } = await import('../../../../lib/eve/goal-store')
    const recorded = await recordEveGoalResult(scope, {
      sessionId: ctx.session.id, turnId: ctx.session.turn.id, callId: ctx.callId,
      goalId: goal.id, generation: goal.generation, result,
    })
    return recorded ? { recorded, evidence } : { recorded }
  },
})

export default defineDynamic(ctx => !ctx.session.parent && turnRequest.get().goal ? reportGoalResult : null)

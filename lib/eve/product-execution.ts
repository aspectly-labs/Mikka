import type { HostedRuntimeSnapshot } from '../hosted-model-selection'
import { asProductPrincipal } from './product-principal'
import type { EveScope } from './scope'

type ExecutionBinding = { sessionId: string; turnId: string }

/** Actual native actions allocate the existing business execution before calling the app. */
export async function beginProductAction(scope: EveScope, input: Pick<ExecutionBinding, 'sessionId' | 'turnId'>, runtime?: HostedRuntimeSnapshot): Promise<string | undefined> {
  return asProductPrincipal(scope, async () => {
    const { agentKitEnabled } = await import('../agent-kit/service')
    if (!agentKitEnabled()) return undefined
    const [{ pool }, { withDirectSession }] = await Promise.all([import('../db'), import('../db/direct-session')])
    return withDirectSession(pool, async client => {
      // Allocation and finish own the same turn, including a turn with no earlier action.
      await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [`eve-settlement:${input.sessionId}:${input.turnId}`])
      const receipt = await client.query('SELECT 1 FROM eve_turn_settlements WHERE session_id=$1 AND turn_id=$2', [input.sessionId, input.turnId])
      if (receipt.rowCount) throw new Error('agentExecutionClosed')
      const { beginAgentExecution } = await import('../../workflows/coordinator/agent-kit-steps')
      const execution = await beginAgentExecution(scope.ownerId, scope.botId, `${input.sessionId}:${input.turnId}`, 0, { harness: 'ai_sdk' }, runtime)
      if (!execution) throw new Error('agentExecutionClosed')
      return execution.id
    })
  })
}

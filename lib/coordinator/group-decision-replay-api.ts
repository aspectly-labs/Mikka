import { groupOriginAllowed, withGroupDecisionMember } from '@/lib/group-conversations-directory'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { Directory } from '@/lib/group-conversations-store'
import { hostedBillingScope } from '@/lib/abuse/context'
import type { invokeDecision } from './decide'
import { GROUP_BASELINE_VERSION, GROUP_POLICY_VERSION, GROUP_V2_POLICY_VERSION, GROUP_V3_POLICY_VERSION } from './group-decision-policy'
import { GROUP_REPLAY_CASE_IDS, replayGroupDecision } from './group-decision-replay'
import { priceGroupDecisions } from './group-decision-trace'
import { groupDecisionTotals } from './group-decision-chain'

export const groupDecisionReplayInput = z.object({caseId:z.string().max(80).refine(value=>GROUP_REPLAY_CASE_IDS.includes(value)),policyVersion:z.enum([GROUP_BASELINE_VERSION,GROUP_V2_POLICY_VERSION,GROUP_V3_POLICY_VERSION,GROUP_POLICY_VERSION])}).strict()
export async function handleGroupDecisionReplay(pool:Pool,directory:Directory,req:{userId:string|null;conversationId:string;method:string;origin:string|null;host:string;body?:string;signal?:AbortSignal},invoke:typeof invokeDecision) {
  const { userId, conversationId } = req
  if (!userId) return {status:401,body:{error:'unauthorized'}}
  if (req.method!=='POST') return {status:405,body:{error:'method_not_allowed'}}
  if (!z.uuid().safeParse(conversationId).success) return {status:404,body:{error:'not_found'}}
  if (!groupOriginAllowed(req)) return { status: 403, body: { error: 'origin_rejected' } }
  if (!req.body || req.body.length > 1000) return { status: 422, body: { error: 'invalid_replay' } }
  let raw: unknown
  try { raw = JSON.parse(req.body) } catch { return { status: 422, body: { error: 'invalid_replay' } } }
  const parsed = groupDecisionReplayInput.safeParse(raw)
  if (!parsed.success) return { status: 422, body: { error: 'invalid_replay' } }
  return withGroupDecisionMember(pool, directory, conversationId, userId, async (client, workspaceId) => {
    const result = await hostedBillingScope.run({ workspaceId, ownerId: userId }, () =>
      replayGroupDecision(parsed.data.caseId, parsed.data.policyVersion,
        (purpose, input, questions, _signal, diagnostics) => invoke(purpose, input, questions, req.signal, diagnostics)))
    result.decisions = await priceGroupDecisions(client, result.decisions)
    Object.assign(result, groupDecisionTotals(result.decisions))
    if (!await directory(workspaceId, userId, [])) return { status: 404, body: { error: 'not_found' } }
    return { status: result.status === 'unavailable' ? 503 : 200, body: result }
  })
}

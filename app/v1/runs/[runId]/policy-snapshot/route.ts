import { z } from 'zod'
import { withDeviceRoute } from '@/lib/device-route'
import { isDeviceAuthorityError } from '@/lib/db/device-scope'
import { authenticateDevice } from '@/lib/device-link'
import { pool } from '@/lib/db'
import { AgentToolApprovalStore } from '@/lib/agent-tool-approval/store'
import { issuePolicySnapshot, policyDistributionContext } from '@/lib/agent-tool-approval/policy-distribution'
import { requestDevicePolicyIssuer } from '@/lib/agent-tool-approval/local-cloud-issuer'
import { signedPolicySnapshotSchema } from '@mikka/protocol/policy-snapshot'
import { verifyPolicySnapshot } from '@mikka/protocol/node-policy-snapshot'

const headers = {'cache-control':'no-store'}
async function handle(request: Request, {params}: {params:Promise<{runId:string}>}) {
  const caller = await authenticateDevice(request)
  if (!caller) return Response.json({error:'Unauthorized'},{status:401,headers})
  const {runId} = await params
  const schema = z.strictObject({deviceId:z.uuid(),snapshot:signedPolicySnapshotSchema})
  let body: unknown
  if (request.method !== 'GET') {
    try { body = await request.json() } catch { return Response.json({ error: 'invalidRequest' }, { status: 400, headers }) }
  }
  const input = request.method === 'GET' ? z.strictObject({ deviceId: z.uuid() }).safeParse({ deviceId: new URL(request.url).searchParams.get('deviceId') }) : schema.safeParse(body)
  if (!z.uuid().safeParse(runId).success || !input.success || (caller.scopeDeviceId && caller.scopeDeviceId !== input.data.deviceId)) return Response.json({error:'invalidRequest'},{status:400,headers})
  try {
    const snapshot = 'snapshot' in input.data ? signedPolicySnapshotSchema.parse(input.data.snapshot) : undefined
    const current = await new AgentToolApprovalStore(pool).policyDistribution({userId:caller.userId,deviceId:input.data.deviceId},runId,snapshot?.payload.revision)
    if (caller.scopeWorkspaceId && !current.workspaceIds.includes(caller.scopeWorkspaceId)) throw Error('policyScopeUnavailable')
    const context = policyDistributionContext(await requestDevicePolicyIssuer(request,caller,input.data.deviceId,runId),caller.userId,input.data.deviceId,runId,current)
    if (!snapshot) return Response.json(context,{headers})
    // Verify the original server signature and retain its exact final composed
    // policy. The current CLI revision alone cannot reconstruct Factory/computer grants.
    const prior = verifyPolicySnapshot(snapshot,context,{runId,deviceId:input.data.deviceId,revision:current.revision},{allowExpired:true})
    return Response.json(issuePolicySnapshot(context,prior.payload.policy),{headers})
  } catch (error) {
    // A revoked token is an authentication failure: withDeviceRoute answers 401, not a policy conflict.
    if (isDeviceAuthorityError(error)) throw error
    return Response.json({error:'policySnapshotUnavailable'},{status:409,headers})
  }
}
export const GET = withDeviceRoute(handle)
export const POST = withDeviceRoute(handle)

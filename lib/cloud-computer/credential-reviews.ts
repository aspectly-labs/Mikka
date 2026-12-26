import 'server-only'
import { lockSubagentEvents } from '@mikka/subagent-events/locking'
import { notifySubagentEvents } from '@/lib/computer/event-log'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { BrowserCaller } from '@/lib/credentials/actors'
import type { BrowserTarget } from '@mikka/credential-security/access'
import { writeTransaction } from '@/lib/operations/write-transaction'
import { SubagentStore } from './subagents'
import { credentialPlanDigest, credentialPlanSchema, credentialReviewSummary, type CredentialPlan } from './credential-plan'
import { wakeTokens, wakeWorkflowSoon } from '@/lib/workflow-wake'

/** Reuse an explicit saved-account login for the exact owner and origin. */
export async function proposeCredentialOperation(pool: Pool, caller: BrowserCaller, target: BrowserTarget, options: { submittedUsername?: string; forcePassword?: boolean } = {}) {
  if (!caller.subagentId || caller.runId || !target.observedInputs?.length) throw new Error('Credential target unavailable')
  const observed = target.observedInputs[0]
  if (target.observedInputs.some(item => item.loaderId !== observed.loaderId || item.epoch !== observed.epoch || item.permissionVersion !== observed.permissionVersion)) throw new Error('Credential target unavailable')
  const basePlan = { actionId: randomUUID(), workspaceId: caller.workspaceId, botId: caller.botId, subagentId: caller.subagentId, epoch: observed.epoch, permissionVersion: observed.permissionVersion, targetId: target.targetId, origin: target.origin, loaderId: observed.loaderId, inputs: target.observedInputs.map(({ backendNodeId, credentialRole }) => ({ backendNodeId, credentialRole })), operation: 'login' as const, summary: credentialReviewSummary(target.origin), expiresAt: Date.now() + 5 * 60_000, ...options }
  type Prepared = { early: { status: 'needs_login' | 'needs_approval'; origin: string } } | { plan: CredentialPlan }
  const prepared = await writeTransaction<Prepared>(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${caller.workspaceId}`])
    const policy = (await client.query('SELECT permission,version FROM workspace_computer_policies WHERE "workspaceId"=$1 FOR SHARE', [caller.workspaceId])).rows[0]
    if (policy?.permission === 'deny' || Number(policy?.version ?? 0) !== basePlan.permissionVersion) throw new Error('Credential policy changed')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`credentials:${caller.userId}:${basePlan.origin}`])
    const credentials = await client.query(`SELECT c.id,s.nonce FROM credentials c JOIN credential_secrets s ON s.credential_id=c.id WHERE c.user_id=$1 AND c.origin=$2 AND c.revoked_at IS NULL AND ($3::text IS NULL OR c.username=$3) ORDER BY c.id LIMIT 2 FOR SHARE OF c,s`, [caller.userId, basePlan.origin, options.submittedUsername ?? null])
    if (credentials.rows.length !== 1) return { early: { status: 'needs_login', origin: basePlan.origin } }
    const plan = credentialPlanSchema.parse({ ...basePlan, credentialId: credentials.rows[0].id, credentialRevision: credentials.rows[0].nonce })
    const row = (await client.query(`SELECT status,epoch,needs,"targetId","activeActionId" FROM bot_subagents WHERE id=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "botId"=$4 FOR UPDATE`, [plan.subagentId, caller.userId, plan.workspaceId, plan.botId])).rows[0]
    if (!row || !['running', 'needs_you'].includes(row.status) || Number(row.epoch) !== plan.epoch || row.targetId !== plan.targetId) throw new Error('Credential target unavailable')
    if (row.activeActionId) {
      const active = (await client.query(`SELECT status FROM pending_actions WHERE id=$1 AND "userId"=$2 FOR SHARE`, [row.activeActionId, caller.userId])).rows[0]
      if (active?.status === 'running') throw new Error('browserActionOutcomeUnknown')
    }
    if (row.needs?.kind === 'approval') {
      const pending = await client.query(`SELECT id FROM pending_actions WHERE id=$1 AND "userId"=$2 AND status='pending' AND "createdAt">now()-interval '5 minutes'`, [row.needs.actionId, caller.userId])
      if (pending.rowCount) return { early: { status: 'needs_approval', origin: target.origin } }
    }
    // pending_actions pins the exact consented plan so replay or forged plans fail closed.
    await client.query(`INSERT INTO pending_actions(id,"userId","botId",action,input,status) VALUES($1,$2,$4,'credential_operation',$3,'running')`, [plan.actionId, caller.userId, JSON.stringify({ ...plan, digest: credentialPlanDigest(caller.userId, plan) }), plan.botId])
    await lockSubagentEvents(client, { ownerId: caller.userId, workspaceId: caller.workspaceId })
    await client.query(`WITH changed AS (UPDATE bot_subagents SET status='running',step='Signing in',needs=NULL,"activeActionId"=$5 WHERE id=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "botId"=$4 RETURNING *) INSERT INTO subagent_events("ownerId","workspaceId","botId","subagentId",event) SELECT "ownerId","workspaceId","botId",id,jsonb_build_object('type','data-subagent','data',jsonb_build_object('botId',"botId",'subagentId',id,'task',task,'state',status,'step',step,'needs',needs)) FROM changed`, [plan.subagentId, caller.userId, plan.workspaceId, plan.botId, plan.actionId])
    return { plan }
  })
  if ('early' in prepared) return prepared.early
  notifySubagentEvents({ ownerId: caller.userId, workspaceId: caller.workspaceId })
  const outcome = await executeCredentialOperation(pool, caller.userId, { ...prepared.plan, digest: credentialPlanDigest(caller.userId, prepared.plan) })
  if ('error' in outcome) throw new Error(outcome.error)
  return { status: String(outcome.data.status ?? 'guarded'), origin: target.origin }
}

export async function executeCredentialOperation(pool: Pool, userId: string, raw: unknown): Promise<{ data: Record<string, unknown> } | { error: string }> {
  let plan: CredentialPlan | undefined
  let bound = false
  try {
    const { digest, ...rest } = z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/) }).passthrough().parse(raw)
    plan = credentialPlanSchema.parse(rest)
    if (credentialPlanDigest(userId, plan) !== digest || plan.expiresAt <= Date.now()) return { error: 'browserActionExpired' }
    const { authorizeSubscriptionWorkspace } = await import('@/lib/subscription-runtime')
    await authorizeSubscriptionWorkspace(userId, plan.workspaceId)
    const ledger = await pool.query(`SELECT 1 FROM pending_actions WHERE id=$1 AND "userId"=$2 AND action='credential_operation' AND status='running' AND input=$3::jsonb AND "createdAt">now()-interval '5 minutes'`, [plan.actionId, userId, JSON.stringify(raw)])
    if (!ledger.rowCount) return { error: 'browserActionExpired' }
    bound = true
    if (!plan.credentialId || !plan.credentialRevision) return { error: 'credentialGrantRevoked' }
    const actor = { userId, workspaceId: plan.workspaceId }, store = new SubagentStore(pool)
    const row = await store.get(actor, plan.botId, plan.subagentId)
    if (row.status !== 'running' || row.activeActionId !== plan.actionId || Number(row.epoch) !== plan.epoch || row.targetId !== plan.targetId) return { error: 'browserActionExpired' }
    const caller = { ...actor, botId: plan.botId, subagentId: plan.subagentId }
    const { credentialStore, executeCredentialLease } = await import('@/lib/credentials/runtime')
    await credentialStore.authorize(caller)
    const target: BrowserTarget = { targetId: plan.targetId, origin: plan.origin, endpoint: '', expiresAt: plan.expiresAt, observedInputs: plan.inputs.map(input => ({ ...input, loaderId: plan!.loaderId, epoch: plan!.epoch, permissionVersion: plan!.permissionVersion })) }
    const consent = await pool.query(`SELECT 1 FROM credentials c JOIN credential_secrets s ON s.credential_id=c.id WHERE c.id=$1 AND c.user_id=$2 AND c.origin=$3 AND c.revoked_at IS NULL AND s.nonce=$4`, [plan.credentialId, userId, plan.origin, plan.credentialRevision])
    if (!consent.rowCount) return { error: 'credentialGrantRevoked' }
    const claimed = await pool.query(`UPDATE pending_actions SET result=$2 WHERE id=$1 AND status='running' AND result IS NULL RETURNING id`, [plan.actionId, { invocationStarted: true }])
    if (!claimed.rowCount) return { error: 'browserActionOutcomeUnknown' }
    const { resolveSubagentBrowserTarget } = await import('./subagent-browser')
    const fresh = await resolveSubagentBrowserTarget(caller)
    if (fresh.targetId !== plan.targetId || fresh.origin !== plan.origin || JSON.stringify(fresh.observedInputs) !== JSON.stringify(target.observedInputs)) return { error: 'browserActionExpired' }
    const lease = await credentialStore.lease(caller, plan.origin, fresh, plan.submittedUsername, plan.forcePassword, { credentialId: plan.credentialId, revision: plan.credentialRevision })
    if (lease.status === 'needs_login') {
      await pool.query(`UPDATE pending_actions SET status='done',result=$2 WHERE id=$1 AND "userId"=$3`, [plan.actionId, { status: 'needs_login' }, userId])
      await pool.query('UPDATE bot_subagents SET "activeActionId"=NULL WHERE id=$1 AND "ownerId"=$2 AND "activeActionId"=$3', [plan.subagentId, userId, plan.actionId])
      await store.update(actor, plan.botId, plan.subagentId, 'needs_you', 'login unavailable', { kind: 'login', site: plan.origin })
      return { data: { status: 'needs_login' } }
    }
    const result = await executeCredentialLease(lease.lease, plan.origin, { ownerId: caller.userId, workspaceId: caller.workspaceId })
    if (result.status !== 'guarded') {
      await store.update(actor, plan.botId, plan.subagentId, 'running', 'Observe login outcome')
      await pool.query(`UPDATE pending_actions SET status='done',result=$2 WHERE id=$1`, [plan.actionId, { status: result.status }])
      return { data: { status: result.status } }
    }
    const p = plan
    const resumed = await writeTransaction(pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${p.workspaceId}`])
      const current = (await client.query(`SELECT s.*,m."sandboxId",COALESCE(p.version,0) AS "permissionVersion",p.permission FROM bot_subagents s JOIN cloud_machines m ON m."workspaceId"=s."workspaceId" AND m."ownerId"=s."ownerId" AND m.state='running' LEFT JOIN workspace_computer_policies p ON p."workspaceId"=s."workspaceId" WHERE s.id=$1 AND s."ownerId"=$2 AND s."workspaceId"=$3 AND s."botId"=$4 FOR UPDATE OF s`, [p.subagentId, userId, p.workspaceId, p.botId])).rows[0]
      if (!current || !['running', 'needs_you'].includes(current.status) || current.activeActionId !== p.actionId || Number(current.epoch) !== p.epoch || current.targetId !== p.targetId || current.permission === 'deny' || Number(current.permissionVersion) !== p.permissionVersion) throw new Error('Credential action expired')
      const liveConsent = await client.query(`SELECT 1 FROM credentials c JOIN credential_secrets s ON s.credential_id=c.id WHERE c.id=$1 AND c.user_id=$2 AND c.origin=$3 AND c.revoked_at IS NULL AND s.nonce=$4 FOR SHARE OF c,s`, [p.credentialId, userId, p.origin, p.credentialRevision])
      if (!liveConsent.rowCount) throw new Error('Credential grant revoked')
      const [{ connectComputer }, { grant, endpointPath }] = await Promise.all([import('@/lib/computer/e2b-provider'), import('./runtime')])
      const capability = await grant(await connectComputer(p.workspaceId, current.sandboxId), current, 'credential-continuation', { actionId: p.actionId, operation: 'submit', targetId: p.targetId, origin: p.origin, loaderId: p.loaderId, inputs: p.inputs })
      const response = await fetch(endpointPath(capability.endpoint, '/credentials/continue'), { method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(25_000) })
      if (!response.ok) throw new Error('Credential action outcome unknown')
      const parsed = z.object({ resumed: z.boolean(), operation: z.enum(['submit', 'clear']) }).strict().parse(await response.json())
      if (parsed.operation !== 'submit') throw new Error('Credential action outcome unknown')
      return parsed.resumed
    })
    if (resumed) await store.update(actor, plan.botId, plan.subagentId, 'running', 'Observe login outcome')
    await pool.query(`UPDATE pending_actions SET status='done',result=$2 WHERE id=$1`, [plan.actionId, { status: resumed ? 'resumed' : 'guarded' }])
    if (!resumed) {
      await pool.query('UPDATE bot_subagents SET "activeActionId"=NULL WHERE id=$1 AND "ownerId"=$2 AND "activeActionId"=$3', [plan.subagentId, userId, plan.actionId])
      await store.update(actor, plan.botId, plan.subagentId, 'needs_you', 'Login needs additional input', { kind: 'login', site: plan.origin })
    }
    return { data: { status: resumed ? 'resumed' : 'guarded' } }
  } catch {
    if (plan && bound) {
      await new SubagentStore(pool).update({ userId, workspaceId: plan.workspaceId }, plan.botId, plan.subagentId, 'needs_you', 'Credential action outcome unknown', { kind: 'login', site: plan.origin }, { ignoreMissing: true })
    }
    return { error: 'browserActionOutcomeUnknown' }
  } finally {
    const subagentId = plan?.subagentId ?? z.object({ subagentId: z.uuid() }).safeParse(raw).data?.subagentId
    if (subagentId) wakeWorkflowSoon(wakeTokens.subagent(subagentId))
  }
}

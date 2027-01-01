import { ActionFailureError } from './action-error'
import type { Pool, PoolClient } from 'pg'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { WorkerDefinitionSnapshot } from './agent-kit/worker'
import { assertOrganizationModelProvider } from './governance/resource-access'
import { McpValidationError, PluginError } from './plugins/contracts'
import { hasE2BRuntimeCredential } from './secrets/e2b-owner-sql'

/** Authority is host data, never a Decision/model argument. References only: no credentials. */
const resource = z.object({
  kind: z.enum(['device', 'api_key', 'subscription', 'e2b', 'cloudflare_sponsored', 'mcp']), id: z.string().min(1), ownerId: z.string().min(1),
  // 'workspace': the workspace's own resource (a workspace API key, decision 2026-11-27-1740); ownerId is the workspace id.
  access: z.enum(['owner', 'workspace_share', 'workspace']), revision: z.string().optional(),
  grantId: z.uuid().optional(), workspaceId: z.uuid().optional(),
})
const account = z.object({
  kind: z.enum(['api_key', 'subscription', 'native_login', 'local_device', 'e2b', 'cloudflare_sponsored']),
  ownerId: z.string().min(1), resourceId: z.string().min(1),
  amount: z.enum(['provider_unknown', 'metered', 'not_applicable']),
})
export const executionIdentitySchema = z.object({
  version: z.literal(1), requester: z.string().min(1), botId: z.string().nullable(), botOwner: z.string().nullable(),
  executionPrincipal: z.string().min(1), workspaceId: z.string().nullable(), outputOwner: z.string().min(1),
  resourceBindings: z.array(resource), billingAccount: z.object({ model: account, runtime: account }),
  personalResourcePolicy: z.literal('requester_only'),
})
export type ExecutionIdentity = z.infer<typeof executionIdentitySchema>

type ExecutionTarget = {
  agentId: string | null
  deviceId: string | null
  deviceRepoId: string | null
  agentDefinition: WorkerDefinitionSnapshot | null
}

/** Local checkouts belong to one device. In hosted execution the physical
 * sandbox is ephemeral, but the assigned Agent, platform and payer are not. */
export function sameExecutionTarget(prior: ExecutionTarget, next: ExecutionTarget): boolean {
  if (!prior.agentId || prior.agentId !== next.agentId || !prior.deviceId || !next.deviceId) return false
  const before = prior.agentDefinition?.executionIdentity?.billingAccount?.runtime
  const after = next.agentDefinition?.executionIdentity?.billingAccount?.runtime
  if (!isDeepStrictEqual(before, after)) return false
  if (before?.kind === 'e2b' || before?.kind === 'cloudflare_sponsored') return true
  return prior.deviceId === next.deviceId && prior.deviceRepoId === next.deviceRepoId
}
type Query = Pick<Pool | PoolClient, 'query'>
type RunAuthority = { userId: string; botId: string | null; deviceId: string | null; agentDefinition: WorkerDefinitionSnapshot | null }

export class ExecutionIdentityError extends Error {
  constructor(options?: ErrorOptions) { super('executionIdentityUnavailable', options); this.name = 'ExecutionIdentityError' }
}
export class ExecutionMcpAuthorityError extends ExecutionIdentityError {}

export function rethrowIdentityFailure(error: unknown): never {
  if (error instanceof ExecutionIdentityError) throw new ActionFailureError('executionAccountUnavailable', undefined, undefined, { cause: error })
  throw error
}

const denied = (): never => { throw new ExecutionIdentityError() }

/** Membership is in the workspace DB, not the application's DB. */
export async function executionMembersActive(workspaceId: string, users: string[], membership?: Query): Promise<boolean> {
  const query = membership ?? (await import('./workspace-db')).workspacePool
  const ids = [...new Set(users)]
  const { rows } = await query.query<{ userId: string }>(`SELECT "userId" FROM mikka_workspace_members
    WHERE "workspaceId"=$1 AND "userId"=ANY($2::text[]) AND status='active'`, [workspaceId, ids])
  return ids.every(id => rows.some(row => row.userId === id))
}

/** Used before selecting resources for a borrowed Bot. A Bot never lends its owner's computer or accounts. */
async function executionBotScope(query: Query, requester: string, botId: string, membership?: Query) {
  const { rows: [bot] } = await query.query<{ ownerId: string | null; workspaceId: string }>('SELECT "ownerId","workspaceId" FROM bots WHERE id=$1 AND "archivedAt" IS NULL', [botId])
  if (!bot?.ownerId || !await executionMembersActive(bot.workspaceId, [requester, bot.ownerId], membership)) return denied()
  return { ownerId: bot.ownerId, workspaceId: bot.workspaceId }
}

/** Freeze only after the host selected a device/model and checked task access. Re-run at each authority boundary. */
export async function freezeExecutionIdentity(query: Query, run: RunAuthority, membership?: Query, workspaceHint?: string | null): Promise<ExecutionIdentity> {
  const definition = run.agentDefinition
  if (!definition || !run.deviceId) return denied()
  const bot = run.botId ? await executionBotScope(query, run.userId, run.botId, membership) : null
  const workspaceId = bot?.workspaceId ?? workspaceHint ?? null
  if (workspaceId && !bot && !await executionMembersActive(workspaceId, [run.userId], membership)) return denied()
  const { rows: [device] } = await query.query<{ ownerId: string; kind: string; enabled: boolean }>('SELECT "ownerId",kind,enabled FROM devices WHERE id=$1', [run.deviceId])
  if (!device?.enabled || device.ownerId !== run.userId) return denied()
  const resourceBindings: ExecutionIdentity['resourceBindings'] = [{ kind: 'device', id: run.deviceId, ownerId: device.ownerId, access: 'owner' }]
  if (definition.customMcp) {
    if (definition.customMcp.workspaceId !== workspaceId) return denied()
    const authority = await (await import('./plugins/workspace-mcp')).validateMcpAuthority(query, run.userId, definition.customMcp, membership).catch(error => {
      if (!(error instanceof PluginError)) throw new McpValidationError('identity_validation', error)
      if (error.code === 'mcpUnavailable') throw new ExecutionMcpAuthorityError({ cause: error })
      throw new ExecutionIdentityError({ cause: error })
    })
    // Validation admits only the requester's own servers (decision 2026-11-27-1700) and the
    // workspace's servers; a "member" workspace server uses the requester's own account.
    for (const grant of authority.servers) resourceBindings.push({ kind: 'mcp', id: grant.id, ownerId: grant.ownerId,
      access: grant.source === 'workspace' ? 'workspace_share' : 'owner', revision: String(grant.revision), ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
    })
  }
  let model: ExecutionIdentity['billingAccount']['model'] = { kind: 'native_login', ownerId: run.userId, resourceId: run.deviceId, amount: 'provider_unknown' }
  if (definition.modelSource === 'local_cli') {
    if (device.kind !== 'local' || definition.pinnedDeviceId !== run.deviceId || definition.apiKey || definition.subscription || definition.credits)
      return denied()
    if (workspaceId && !await (await import('./personal-policy')).workspaceMemberCredentialsAllowed(query, workspaceId)) return denied()
  }
  if (definition.apiKey && definition.subscription) return denied()
  if (definition.apiKey) {
    if (workspaceId) await assertOrganizationModelProvider(workspaceId, 'api-key', membership)
    // The run owner's own key, or the key of the workspace the run is in (decision 2026-11-27-1740). Never another member's key.
    const { rows: [key] } = await query.query<{ ownerId: string | null; workspaceId: string | null }>('SELECT "ownerId","workspaceId"::text AS "workspaceId" FROM model_api_keys WHERE id=$1', [definition.apiKey.keyId])
    // The run owner's own key only while the workspace's admin switch allows members' own keys.
    const own = !!key && key.ownerId === run.userId && (!workspaceId || await (await import('./personal-policy')).workspaceMemberCredentialsAllowed(query, workspaceId))
    if (!key || (!own && (!workspaceId || key.workspaceId !== workspaceId || !await executionMembersActive(workspaceId, [run.userId], membership)))) return denied()
    const keyOwner = own ? run.userId : workspaceId!
    resourceBindings.push(own ? { kind: 'api_key', id: definition.apiKey.keyId, ownerId: keyOwner, access: 'owner' }
      : { kind: 'api_key', id: definition.apiKey.keyId, ownerId: keyOwner, access: 'workspace', workspaceId: workspaceId! })
    model = { kind: 'api_key', ownerId: keyOwner, resourceId: definition.apiKey.keyId, amount: 'provider_unknown' }
  } else if (definition.subscription) {
    const { rows: [binding] } = await query.query<{ ownerId: string; workspaceId: string; revision: string; modelId: string; route: string }>(`SELECT b."ownerId",b."workspaceId",b."connectionRevision"::text AS revision,b."modelId",b.route
      FROM byos_bindings b JOIN byos_connections c ON c.id=b."connectionId" AND c."ownerId"=b."ownerId"
      AND c.state='connected' AND NOT c.paused AND c.epoch=b."connectionRevision" WHERE b.id=$1`, [definition.subscription.bindingId])
    // A subscription serves its owner only (decision 2026-11-17), and in a team workspace only while
    // the team switch allows members' own credentials (decision 2026-11-27-1740).
    if (!binding || binding.modelId !== definition.subscription.modelId || binding.route !== definition.subscription.route || binding.ownerId !== run.userId) return denied()
    const { workspaceMemberCredentialsAllowed } = await import('./personal-policy')
    for (const scope of new Set([workspaceId, binding.workspaceId].filter((value): value is string => !!value))) {
      if (!await workspaceMemberCredentialsAllowed(query, scope)) return denied()
    }
    resourceBindings.push({ kind: 'subscription', id: definition.subscription.bindingId, ownerId: binding.ownerId, access: 'owner', revision: binding.revision })
    model = { kind: 'subscription', ownerId: binding.ownerId, resourceId: definition.subscription.bindingId, amount: 'provider_unknown' }
  // A credits-only definition bills the catalogue model through Mikka's native login — the
  // same 'native_login' account shape queued credits runs already freeze with.
  } else if (!definition.credits && device.kind === 'cloud') return denied()
  const placement=definition.taskMachine
  if (placement) {
    if (device.kind!=='cloud'||placement.provider!=='cloudflare'||placement.payer!=='mikka'||placement.ownerId!==run.userId||(run.botId!==null&&placement.botId!==run.botId)||placement.workspaceId!==workspaceId||
        (definition.taskCompute ? definition.taskCompute.provider!=='cloudflare' : !placement.requestEventId)||
        !['codex','claude_code'].includes(definition.harness)||definition.projectExecution?.repositoryKey!==placement.repositoryKey) return denied()
    await (await import('./cloud-computer/sponsored-task')).verifySponsoredChoice(query,placement)
    resourceBindings.push({kind:'cloudflare_sponsored',id:workspaceId!,ownerId:'mikka-hosted',access:'workspace_share',workspaceId:workspaceId!})
  } else if (device.kind === 'cloud') {
    if (!await hasE2BRuntimeCredential(query, run.userId)) return denied()
    resourceBindings.push({ kind: 'e2b', id: run.userId, ownerId: run.userId, access: 'owner' })
  }
  return { version: 1, requester: run.userId, botId: run.botId, botOwner: bot?.ownerId ?? null,
    executionPrincipal: run.userId, workspaceId, outputOwner: run.userId, resourceBindings,
    billingAccount: { model, runtime: placement ? { kind:'cloudflare_sponsored', ownerId:'mikka-hosted', resourceId:placement.workspaceId, amount:'metered' } : { kind: device.kind === 'cloud' ? 'e2b' : 'local_device', ownerId: device.ownerId, resourceId: device.kind === 'cloud' ? run.userId : run.deviceId, amount: device.kind === 'cloud' ? 'provider_unknown' : 'not_applicable' } },
    personalResourcePolicy: 'requester_only' }
}

/** Existing historical runs stay explicitly unattributed; they gain no new sharing authority. */
export async function revalidateExecutionIdentity(query: Query, run: RunAuthority, membership?: Query): Promise<ExecutionIdentity | null> {
  const frozen = run.agentDefinition?.executionIdentity
  if (frozen === undefined) return null
  const parsed = executionIdentitySchema.safeParse(frozen)
  if (!parsed.success) return denied()
  const current = await freezeExecutionIdentity(query, run, membership, parsed.data.workspaceId)
  if (!isDeepStrictEqual(parsed.data, current)) return denied()
  return parsed.data
}

export async function executionIdentityForRun(query: Query, runId: string, userId?: string, membership?: Query): Promise<ExecutionIdentity | null> {
  const { rows: [run] } = await query.query<RunAuthority>('SELECT "userId","botId","deviceId","agentDefinition" FROM agent_runs WHERE id=$1', [runId])
  if (!run || (userId && run.userId !== userId)) return denied()
  return revalidateExecutionIdentity(query, run, membership)
}

/** A cloud task is admitted before its dedicated sandbox device exists.
 * Registration may update that device while retaining the runtime and every other grant. */
export async function rebindExecutionDevice(query: Query, run: RunAuthority, deviceId: string, membership?: Query): Promise<WorkerDefinitionSnapshot | null> {
  if (!run.agentDefinition?.executionIdentity) return run.agentDefinition
  const prior = executionIdentitySchema.parse(run.agentDefinition.executionIdentity)
  if (prior.billingAccount.runtime.kind === 'local_device') return denied()
  const next = await freezeExecutionIdentity(query, { ...run, deviceId }, membership, prior.workspaceId)
  const standing = (identity: ExecutionIdentity) => ({ requester: identity.requester, botId: identity.botId, botOwner: identity.botOwner,
    executionPrincipal: identity.executionPrincipal, workspaceId: identity.workspaceId, outputOwner: identity.outputOwner,
    resourceBindings: identity.resourceBindings.filter(binding => binding.kind !== 'device'),
    model: identity.billingAccount.model.kind === 'native_login' ? { ...identity.billingAccount.model, resourceId: null } : identity.billingAccount.model, runtime: identity.billingAccount.runtime, personalResourcePolicy: identity.personalResourcePolicy })
  if (!isDeepStrictEqual(standing(prior), standing(next))) return denied()
  return { ...run.agentDefinition, executionIdentity: next }
}

async function activeRun(query: Query, runId: string, userId: string) {
  const { rows: [run] } = await query.query<RunAuthority & { status: string; stopRequestedAt: Date | null; leaseExpiresAt: Date | null }>(
    'SELECT "userId","botId","deviceId","agentDefinition",status,"stopRequestedAt","leaseExpiresAt" FROM agent_runs WHERE id=$1', [runId])
  if (!run || run.userId !== userId) return null
  if (run.stopRequestedAt || !['queued', 'preparing', 'running', 'waiting_input', 'finishing'].includes(run.status)) return denied()
  if (run.deviceId && run.status !== 'queued' && (!run.leaseExpiresAt || new Date(run.leaseExpiresAt).getTime() <= Date.now())) return denied()
  return run
}

/** The last authorization point before a provider call, after discovery/decision IO. */
export async function activeExecutionIdentity(query: Query, runId: string, userId: string, membership?: Query): Promise<ExecutionIdentity | null> {
  const run = await activeRun(query, runId, userId)
  if (!run) return denied()
  return revalidateExecutionIdentity(query, run, membership)
}

/** Read the grants and revalidate the execution from the same frozen definition. */
export async function runMcpAuthority(query: Query, runId: string, userId: string) {
  const run = await activeRun(query, runId, userId)
  if (!run?.agentDefinition?.customMcp) return null
  const identity = await revalidateExecutionIdentity(query, run)
  if (!identity) throw new PluginError('mcpUnavailable', 403)
  return { requester: userId, workspaceId: identity.workspaceId, servers: run.agentDefinition.customMcp.servers }
}

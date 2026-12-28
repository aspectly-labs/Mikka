import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OperationError } from './write-error'
import { DIRECT_APP_WRITE_VERSION, storedWritePermissions, writeAction } from './write-policy'
import { digest, parseDefinition, type DefinitionSnapshot } from '@/lib/agent-kit/definition'
import { supportsWritePlanning } from './write-planning-model'

/** Values originate from the authenticated host, not tool arguments. Call in
 * the effect transaction and keep the row locks until the effect is fenced. */
export type WritePolicyScope = z.infer<typeof scopeSchema>
const scopeSchema = z.object({ ownerId: z.string().min(1), botId: z.uuid().nullable(), workspaceId: z.uuid().nullable(), runId: z.uuid(), action: writeAction }).strict().refine(s => (s.botId === null) === (s.workspaceId === null))

/** Binds the write to its running run, Bot and workspace. A direct write (every
 * new one) is allowed once that binding holds; numeric policy versions keep the
 * stored deny check for receipts created before. There is no ask
 * (ADR 2026-11-27-1615). */
export async function lockWritePolicy(tx: PoolClient, input: WritePolicyScope, options: { direct?: boolean } = {}) {
  const scope = scopeSchema.parse(input)
  const key = scope.botId ?? 'coordinator'
  // The head is identity only: it binds the run to its Bot and workspace and
  // names the definition version. Its external-write columns are not read.
  const head = await tx.query<{ workspace_id: string | null; active_version: string }>(
    'select workspace_id,active_version from agent_kit_heads where owner_id=$1 and bot_key=$2 for share', [scope.ownerId, key])
  const identity = head.rows[0]
  if (!identity || identity.workspace_id !== scope.workspaceId) throw new OperationError('writePolicyUnavailable')
  const execution = await tx.query<{ status: string; snapshot: DefinitionSnapshot; version_id: string }>('select status,snapshot,version_id from agent_kit_executions where owner_id=$1 and bot_key=$2 and id=$3 for share', [scope.ownerId, key, scope.runId])
  const row = execution.rows[0]
  const snapshot = row?.snapshot
  if (!row || row.status !== 'running' || !snapshot || !supportsWritePlanning(snapshot.runtime) || row.version_id !== snapshot.revisionId || digest(snapshot.definition) !== snapshot.definitionDigest || !Array.isArray(snapshot.effectiveTools) || !snapshot.effectiveTools.includes(scope.action) || !parseDefinition(snapshot.definition).tools.includes(scope.action as never)) throw new OperationError('writeRunUnavailable')
  const current = await tx.query<{ definition: unknown; digest: string }>('select definition,digest from agent_kit_versions where owner_id=$1 and bot_key=$2 and id=$3', [scope.ownerId, key, identity.active_version])
  const definition = current.rows[0]
  if (!definition || digest(definition.definition) !== definition.digest || !parseDefinition(definition.definition).tools.includes(scope.action as never)) throw new OperationError('writeRunUnavailable')
  if (options.direct) return { decision: 'allow' as const, version: DIRECT_APP_WRITE_VERSION }
  type PolicyRow = { external_write_permissions: unknown; external_write_policy_version: string }
  let policy: PolicyRow
  if (!scope.workspaceId) {
    // Only a legacy Coordinator without a workspace reads its owner's ceiling.
    const legacy = await tx.query<PolicyRow>(
      'select external_write_permissions,external_write_policy_version from agent_kit_heads where owner_id=$1 and bot_key=$2 for share', [scope.ownerId, key])
    policy = legacy.rows[0]
    if (!policy) throw new OperationError('writePolicyUnavailable')
  } else {
    // Serialize absence as well as existing rows with the settings writer.
    await tx.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [`workspace-external-write:${scope.workspaceId}`])
    const workspace = await tx.query<PolicyRow>('select external_write_permissions,external_write_policy_version from workspace_computer_policies where "workspaceId"=$1 for share', [scope.workspaceId])
    policy = workspace.rows[0] ?? { external_write_permissions: {}, external_write_policy_version: '0' }
  }
  const version = String(policy.external_write_policy_version)
  const permissions = storedWritePermissions.safeParse(policy.external_write_permissions)
  if (!/^\d+$/.test(version) || !permissions.success) throw new OperationError('writePolicyUnavailable')
  const denied = Object.hasOwn(permissions.data, scope.action) && permissions.data[scope.action] === 'deny'
  return { decision: denied ? 'deny' as const : 'allow' as const, version }
}

/** Readback only: binds an already-recorded write to its owner, Bot and
 * workspace and to a run that exists, in any state. It grants no effect: the
 * caller may only read the ledger and the provider's evidence. A run that has
 * ended, a revoked tool or a moved policy version do not stop a readback. */
export async function lockWriteRunBinding(tx: PoolClient, input: WritePolicyScope) {
  const scope = scopeSchema.parse(input)
  const key = scope.botId ?? 'coordinator'
  const head = await tx.query<{ workspace_id: string | null }>('select workspace_id from agent_kit_heads where owner_id=$1 and bot_key=$2 for share', [scope.ownerId, key])
  if (!head.rows[0] || head.rows[0].workspace_id !== scope.workspaceId) throw new OperationError('writePolicyUnavailable')
  const execution = await tx.query<{ status: string }>('select status from agent_kit_executions where owner_id=$1 and bot_key=$2 and id=$3 for share', [scope.ownerId, key, scope.runId])
  if (!execution.rows[0]) throw new OperationError('writeRunUnavailable')
  return { running: execution.rows[0].status === 'running' }
}

import type { Pool } from 'pg'
import { z } from 'zod'
import { AgentKitError, type AgentScope } from '@/lib/agent-kit/store'
import type { MailboxTransactionGuard } from '@/lib/mailbox-transaction-guard'
import { storedWritePermissions, writeAction } from './write-policy'
import { writeTransaction } from './write-transaction'

export const writePolicySettingsSchema = z.record(writeAction, z.enum(['allow', 'deny']))
  .refine(value => Object.keys(value).length <= 100)
const versionSchema = z.string().regex(/^(0|[1-9]\d*)$/)
const storedPolicy = z.object({ permissions: storedWritePermissions, version: z.coerce.string().pipe(versionSchema) })

/** Host supplies workspace membership lease; model input cannot select identity. */
export function createWritePolicySettings(pool: Pool, membershipGuard: (scope: AgentScope) => MailboxTransactionGuard | undefined) {
  async function workspace(scope: AgentScope, change?: z.infer<typeof storedPolicy>) {
    const guard = membershipGuard(scope)
    if (!scope.botId || !scope.workspaceId || !guard) throw new AgentKitError('agentScopeNotFound', 404)
    return writeTransaction(pool, async tx => {
      await tx.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [`workspace-external-write:${scope.workspaceId}`])
      const result = await tx.query<{ permissions: unknown; version: string }>('select external_write_permissions as permissions,external_write_policy_version as version from workspace_computer_policies where "workspaceId"=$1 for update', [scope.workspaceId])
      const row = result.rows[0] ?? { permissions: {}, version: '0' }
      if (!change) return storedPolicy.parse(row)
      if (String(row.version) !== change.version) throw new AgentKitError('writePolicyChanged')
      return change
    }, { guard, guardedWork: async (tx, value, lease) => {
      if (!lease?.workspaceClient) throw new AgentKitError('agentScopeNotFound', 404)
      if (!change) return value
      const member = await lease.workspaceClient.query(`select role from mikka_workspace_members where "workspaceId"=$1 and "userId"=$2 and status='active' for share`, [scope.workspaceId, scope.ownerId])
      if (member.rows[0]?.role !== 'admin') throw new AgentKitError('workspaceAccessDenied', 403)
      const result = await tx.query(`insert into workspace_computer_policies ("workspaceId",permission,external_write_permissions,external_write_policy_version)
          values ($1,'allow',$2,case when $2::jsonb='{}'::jsonb then 0 else 1 end)
          on conflict ("workspaceId") do update set external_write_permissions=$2
          returning external_write_permissions as permissions,external_write_policy_version as version`, [scope.workspaceId, value.permissions])
      return storedPolicy.parse(result.rows[0])
    } })
  }

  return {
    readWorkspace: (scope: AgentScope) => workspace(scope),
    setWorkspace: (scope: AgentScope, raw: unknown, expected: string) => workspace(scope, {
      permissions: writePolicySettingsSchema.parse(raw),
      version: versionSchema.parse(expected),
    }),
  }
}

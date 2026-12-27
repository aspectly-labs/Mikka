import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import { looksLikeSecretValue, toAuditRow } from '@/lib/audit/events'
import { withExecutionDeadlineTransaction } from '@/lib/db/execution-deadline'
import { organizationAuditRow } from './audit-events'
import { deploymentMode } from './edition'
import { GovernanceError } from './errors'
import { resolveEntitlements, type PlanGrant } from './policy'

const fields = {
  expectedPlan: z.enum(['free', 'pro', 'enterprise']),
  source: z.enum(['cloud', 'license']),
  seatLimit: z.number().int().min(1).max(100_000).nullable().default(null),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  reason: z.enum(['evaluation', 'licensed', 'downgrade', 'correction']),
  operator: z.string().trim().min(1).max(120).refine(value => !looksLikeSecretValue(value)),
}
const targets = {
  workspace: z.strictObject({ ...fields, workspaceId: z.uuid(), plan: z.enum(['free', 'pro']) }),
  organization: z.strictObject({ ...fields, organizationId: z.uuid(), plan: z.enum(['free', 'enterprise']) }),
}

/** Only the database operator can grant a plan. No route, membership or payment mutation. */
export async function provisionPlan(
  database: Pick<Pool, 'connect'>, target: keyof typeof targets, input: unknown,
  { apply = false }: { apply?: boolean } = {},
) {
  const value = targets[target].parse(input)
  const mode = deploymentMode()
  if (value.source !== (mode === 'cloud' ? 'cloud' : 'license')) throw new GovernanceError('invalid_request')
  if (value.plan === 'free' && (value.seatLimit !== null || value.expiresAt !== null)) throw new GovernanceError('invalid_request')
  const expiresAt = value.expiresAt ? new Date(value.expiresAt) : null
  const organization = 'organizationId' in value
  const id = organization ? value.organizationId : value.workspaceId
  return withExecutionDeadlineTransaction(database, 'governanceWrite', async client => {
    // Binding locks the Workspace before the Organization. A grant locks only its own target.
    if (organization) {
      const { rows: [org] } = await client.query<{ archivedAt: Date | null }>('select "archivedAt" from mikka_organizations where id=$1 for update', [id])
      if (!org) throw new GovernanceError('not_found')
      if (org.archivedAt) throw new GovernanceError('access_denied')
    } else {
      const { rows: [workspace] } = await client.query<{ kind: 'personal' | 'team' }>('select kind from mikka_workspaces where id=$1 for update', [id])
      if (!workspace) throw new GovernanceError('not_found')
      if (workspace.kind !== 'team') throw new GovernanceError('personal_workspace')
      const { rowCount } = await client.query('select "organizationId" from mikka_organization_workspaces where "workspaceId"=$1', [id])
      if (rowCount) throw new GovernanceError('workspace_attached')
    }
    const { rows: [previous] } = organization
      ? await client.query<PlanGrant>('select plan,source,"seatLimit","expiresAt" from mikka_organization_entitlements where "organizationId"=$1', [id])
      : await client.query<PlanGrant>('select plan,source,"seatLimit","expiresAt" from mikka_workspace_entitlements where "workspaceId"=$1', [id])
    const now = new Date()
    if (expiresAt && expiresAt <= now) throw new GovernanceError('invalid_request')
    const before = resolveEntitlements({ kind: 'team', mode, grant: previous, now })
    if (before.plan !== value.expectedPlan) throw new GovernanceError(organization ? 'invalid_request' : 'plan_changed')
    const grant = { plan: value.plan, source: value.source, seatLimit: value.seatLimit, expiresAt }
    const after = resolveEntitlements({ kind: 'team', mode, grant, now })
    const { rows: [{ activeHumans }] } = organization
      ? await client.query<{ activeHumans: number }>(`select count(distinct m."userId")::int as "activeHumans" from mikka_workspace_members m
        join mikka_organization_workspaces w on w."workspaceId"=m."workspaceId" where w."organizationId"=$1 and m.status='active'`, [id])
      : await client.query<{ activeHumans: number }>(`select count(*)::int as "activeHumans" from mikka_workspace_members where "workspaceId"=$1 and status='active'`, [id])
    const changed = !previous || previous.plan !== grant.plan || previous.source !== grant.source
      || previous.seatLimit !== grant.seatLimit || previous.expiresAt?.getTime() !== expiresAt?.getTime()
    // Validate each audit payload even on preview and identical replay.
    const metadata = { fromPlan: before.plan, toPlan: value.plan, source: value.source, seatLimit: value.seatLimit, expiresAt: value.expiresAt, reason: value.reason }
    const params = [id, grant.plan, grant.source, grant.seatLimit, grant.expiresAt]
    if (organization) {
      const audit = organizationAuditRow({ organizationId: id, actorId: `operator:${value.operator}`, action: 'entitlement.changed', targetId: id, metadata })
      if (apply && changed) {
        await client.query(`insert into mikka_organization_entitlements ("organizationId",plan,source,"seatLimit","expiresAt") values($1,$2,$3,$4,$5)
          on conflict ("organizationId") do update set plan=excluded.plan,source=excluded.source,"seatLimit"=excluded."seatLimit","expiresAt"=excluded."expiresAt","updatedAt"=now()`, params)
        await client.query(`insert into mikka_organization_audit_events (id,"organizationId","actorId",action,"targetId",metadata,result,"correlationId","createdAt") values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [audit.id, audit.organizationId, audit.actorId, audit.action, audit.targetId, audit.metadata, audit.result, audit.correlationId, audit.createdAt])
      }
    } else {
      const payload = toAuditRow({ workspaceId: id, actor: { type: 'system', id: value.operator, name: value.operator },
        action: 'workspace.entitlements_changed', target: { type: 'workspace', id }, metadata })
      if (apply && changed) {
        await client.query(`insert into mikka_workspace_entitlements ("workspaceId",plan,source,"seatLimit","expiresAt") values($1,$2,$3,$4,$5)
          on conflict ("workspaceId") do update set plan=excluded.plan,source=excluded.source,"seatLimit"=excluded."seatLimit","expiresAt"=excluded."expiresAt","updatedAt"=now()`, params)
        await client.query('insert into workspace_audit_outbox(id,"workspaceId",payload,"createdAt") values($1,$2,$3,now())', [randomUUID(), id, payload])
      }
    }
    const scope = organization ? { organizationId: id } : { workspaceId: id }
    return { ...scope, applied: apply, changed, before, after, activeHumans,
      overLimit: after.activeHumanLimit !== null && activeHumans > after.activeHumanLimit }
  })
}

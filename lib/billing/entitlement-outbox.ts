import 'server-only'
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { db, pool } from '@/lib/db'
import { billingEntitlementOutbox } from '@/lib/db/schema'
import { organizationBillingAccounts, organizationEntitlements, organizations, organizationWorkspaces } from '@/lib/db/governance-schema'
import { workspaceEntitlements } from '@/lib/db/team-entitlements-schema'
import { workspaces } from '@/lib/db/workspace-schema'
import { workspaceDb } from '@/lib/workspace-db'
import { enqueueWorkspaceAudit } from '@/lib/audit/delivery'
import { enqueueOrganizationAudit } from '@/lib/governance/audit'

type OutboxReceipt = typeof billingEntitlementOutbox.$inferSelect

/** APP owns the durable receipt; Workspace delivery happens after its commit. */
async function deliverBillingEntitlement(receipt: OutboxReceipt, unattended: boolean): Promise<void> {
  // Unlike SKIP LOCKED, NOWAIT distinguishes a busy row from a deleted tenant.
  // Only the unattended sweep can continue past the error to other receipts.
  const rowLock = unattended ? { noWait: true } as const : undefined
  await workspaceDb.transaction(async tx => {
    const [workspace] = await tx.select({ id: workspaces.id, kind: workspaces.kind }).from(workspaces)
      .where(eq(workspaces.id, receipt.workspaceId)).for('update', rowLock).limit(1)
    // Deletion retains the APP payment history. It cannot re-create a tenant.
    if (!workspace) return
    const [prior] = await tx.select().from(workspaceEntitlements).where(eq(workspaceEntitlements.workspaceId, workspace.id)).limit(1)
    const values = { billingPlan: receipt.plan, billingExpiresAt: receipt.expiresAt,
      billingRevision: receipt.revision, billingSubscriptionId: receipt.subscriptionId, updatedAt: new Date() }
    const applied = await tx.insert(workspaceEntitlements).values({ workspaceId: workspace.id, ...values })
      .onConflictDoUpdate({ target: workspaceEntitlements.workspaceId, set: values,
        setWhere: sql`${workspaceEntitlements.billingRevision}<${receipt.revision}` }).returning({ id: workspaceEntitlements.workspaceId })
    if (applied.length) await enqueueWorkspaceAudit(tx, { workspaceId: workspace.id,
      actor: { type: 'system', name: 'Stripe' }, action: 'workspace.entitlements_changed',
      metadata: { fromPlan: prior?.billingPlan ?? 'free', toPlan: receipt.plan, source: 'cloud', seatLimit: null,
        expiresAt: receipt.expiresAt?.toISOString() ?? null, reason: 'correction' } })
    const [link] = await tx.select().from(organizationWorkspaces).where(eq(organizationWorkspaces.workspaceId, workspace.id)).limit(1)
    if (!link || workspace.kind !== 'team') return
    const [organization] = await tx.select({ archivedAt: organizations.archivedAt }).from(organizations)
      .where(eq(organizations.id, link.organizationId)).for('update', rowLock).limit(1)
    if (!organization || organization.archivedAt) return
    const [account] = await tx.select().from(organizationBillingAccounts).where(and(
      eq(organizationBillingAccounts.organizationId, link.organizationId), eq(organizationBillingAccounts.workspaceId, workspace.id))).limit(1)
    if (!account) return
    const [old] = await tx.select().from(organizationEntitlements).where(eq(organizationEntitlements.organizationId, link.organizationId)).limit(1)
    const appliedOrganization = await tx.insert(organizationEntitlements).values({ organizationId: link.organizationId,
      billingWorkspaceId: workspace.id, ...values }).onConflictDoUpdate({ target: organizationEntitlements.organizationId,
      set: { billingWorkspaceId: workspace.id, ...values }, setWhere: or(
        sql`${organizationEntitlements.billingWorkspaceId} IS DISTINCT FROM ${workspace.id}::uuid`,
        sql`${organizationEntitlements.billingRevision}<${receipt.revision}`) }).returning({ id: organizationEntitlements.organizationId })
    if (appliedOrganization.length) await enqueueOrganizationAudit(tx, { organizationId: link.organizationId, actorId: 'stripe',
      action: 'entitlement.changed', targetId: workspace.id, metadata: { fromPlan: old?.billingPlan ?? 'free', toPlan: receipt.plan,
        source: 'cloud', expiresAt: receipt.expiresAt?.toISOString() ?? null, revision: receipt.revision, reason: 'billing_projection' } })
  })
  await db.update(billingEntitlementOutbox).set({ deliveredAt: new Date() })
    .where(and(eq(billingEntitlementOutbox.eventId, receipt.eventId),
      eq(billingEntitlementOutbox.revision, receipt.revision), isNull(billingEntitlementOutbox.deliveredAt)))
}

/**
 * Stripe retries the verified webhook until delivery succeeds. APP receipts are
 * durable before we acquire a Workspace connection; no cross-database lock or
 * transaction is assumed. Duplicate/out-of-order deliveries use the monotone
 * account revision and never replay ledger grants or audit events.
 *
 * Webhooks prioritize their own events within one bounded batch. Unattended
 * sweeps page past failed receipts, retaining the first error until the scan
 * ends, so an unavailable Workspace cannot starve another tenant.
 */
export async function drainBillingEntitlements(eventIds?: readonly string[]): Promise<void> {
  if (eventIds) return deliverEntitlements(eventIds)
  const { deliverMeteredUsage } = await import('./metronome-delivery')
  await Promise.all([deliverEntitlements(), deliverMeteredUsage(pool)])
}

async function deliverEntitlements(eventIds?: readonly string[]): Promise<void> {
  const requested = eventIds ? new Set(eventIds) : undefined
  // Revisions belong to accounts, so eventId breaks ties across tenants.
  // Fix the upper boundary once; new work cannot keep extending this pass.
  const [last] = requested ? [] : await db.select({ revision: billingEntitlementOutbox.revision, eventId: billingEntitlementOutbox.eventId })
    .from(billingEntitlementOutbox).where(isNull(billingEntitlementOutbox.deliveredAt))
    .orderBy(desc(billingEntitlementOutbox.revision), desc(billingEntitlementOutbox.eventId)).limit(1)
  if (!requested && !last) return
  let cursor: Pick<OutboxReceipt, 'revision' | 'eventId'> | undefined
  let rows: OutboxReceipt[]
  let failure: unknown
  do {
    rows = await db.select().from(billingEntitlementOutbox)
      .where(and(isNull(billingEntitlementOutbox.deliveredAt),
        cursor ? sql`(${billingEntitlementOutbox.revision}, ${billingEntitlementOutbox.eventId}) > (${cursor.revision}, ${cursor.eventId})` : undefined,
        last ? sql`(${billingEntitlementOutbox.revision}, ${billingEntitlementOutbox.eventId}) <= (${last.revision}, ${last.eventId})` : undefined))
      .orderBy(...(requested?.size
        ? [sql`case when ${inArray(billingEntitlementOutbox.eventId, [...requested])} then 0 else 1 end`]
        : []), asc(billingEntitlementOutbox.revision), asc(billingEntitlementOutbox.eventId)).limit(100)
    for (const receipt of rows) {
      try { await deliverBillingEntitlement(receipt, requested === undefined) }
      catch (error) {
        if (!requested || requested.has(receipt.eventId)) { failure ??= error; continue }
        console.error('[billing] entitlement delivery pending', { eventId: receipt.eventId,
          name: error instanceof Error ? error.name : 'UnknownError' })
      }
    }
    cursor = rows.at(-1)
  } while (!requested && rows.length === 100)
  if (failure) throw failure
  // A webhook's bounded scan may omit its own row; foreign backlog never
  // asks Stripe to retry a successfully projected event.
  if (requested && rows.length === 100) {
    const ownPending = requested?.size
      ? (await db.select({ eventId: billingEntitlementOutbox.eventId }).from(billingEntitlementOutbox)
        .where(and(inArray(billingEntitlementOutbox.eventId, [...requested]), isNull(billingEntitlementOutbox.deliveredAt))).limit(1)).length > 0
      : false
    if (ownPending) throw new Error('billing_entitlement_delivery_backlog')
    console.warn('[billing] entitlement delivery backlog', { pending: rows.length })
  }
}

export async function billingEntitlementNextDue(): Promise<number | null> {
  const { rows: [row] } = await pool.query<{ due: Date | null }>(`SELECT least(
    (SELECT min("createdAt") FROM billing_entitlement_outbox WHERE "deliveredAt" IS NULL),
    (SELECT CASE WHEN min("metronomeDueAt") <= now() THEN now()+interval '1 second'
      ELSE min("metronomeDueAt") END FROM hosted_usage)) AS due`)
  return row.due?.getTime() ?? null
}

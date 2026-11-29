import 'server-only'
import { randomUUID } from 'node:crypto'
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { billingEntitlementOutbox, workspaceBilling } from '@/lib/db/schema'
import { organizationBillingAccounts, organizationEntitlements, organizations, organizationWorkspaces } from '@/lib/db/governance-schema'
import { workspaceEntitlements } from '@/lib/db/team-entitlements-schema'
import { workspaces } from '@/lib/db/workspace-schema'
import { workspaceDb } from '@/lib/workspace-db'
import { enqueueWorkspaceAudit } from '@/lib/audit/delivery'
import { enqueueOrganizationAudit } from '@/lib/governance/audit'

type OutboxReceipt = typeof billingEntitlementOutbox.$inferSelect

/** APP owns the durable receipt; Workspace delivery happens after its commit. */
async function deliverBillingEntitlement(receipt: OutboxReceipt): Promise<void> {
  // Release the APP connection before taking a Workspace lease. Seat senders
  // acquire those pools in the opposite direction; nesting them can exhaust both.
  const [current] = receipt.seatObservation ? await db.select({ revision: workspaceBilling.billingRevision,
    subscriptionId: workspaceBilling.stripeSubscriptionId, priceId: workspaceBilling.stripePriceId,
    model: workspaceBilling.billingModel, status: workspaceBilling.status }).from(workspaceBilling)
    .where(eq(workspaceBilling.workspaceId, receipt.workspaceId)).limit(1) : []
  await workspaceDb.transaction(async tx => {
    const [workspace] = await tx.select({ id: workspaces.id, kind: workspaces.kind }).from(workspaces)
      .where(eq(workspaces.id, receipt.workspaceId)).for('update').limit(1)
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
    if (applied.length && receipt.seatObservation) {
      // A newer APP receipt owns recovery. The provider quantity belongs to this
      // immutable receipt: another sender may have already changed APP seats.
      if (current?.revision === receipt.revision && current.subscriptionId === receipt.subscriptionId
        && current.priceId === receipt.seatObservation.priceId && current.model === 'resource_v1' && current.status === 'active') {
        const { activeSeatCountForBillingAccount } = await import('./seat-sync')
        const desired = await activeSeatCountForBillingAccount(workspace.id)
        if (receipt.seatObservation.quantity !== desired.seats) {
          const { enqueueBillingSeatSync } = await import('@/lib/governance/member-outbox')
          // Commit the repair with the monotone Workspace receipt. A repeated
          // event or lost APP acknowledgement cannot append the same intent twice.
          await enqueueBillingSeatSync(tx, workspace.id, randomUUID())
        }
      }
    }
    const [link] = await tx.select().from(organizationWorkspaces).where(eq(organizationWorkspaces.workspaceId, workspace.id)).limit(1)
    if (!link || workspace.kind !== 'team') return
    const [organization] = await tx.select({ archivedAt: organizations.archivedAt }).from(organizations)
      .where(eq(organizations.id, link.organizationId)).for('update').limit(1)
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
 * Each bounded sweep prioritizes the caller's events so an unavailable
 * Workspace cannot head-of-line block another tenant's delivery. When the
 * caller names its events, only those failures fail its webhook; unrelated
 * failures stay queued for their own retry.
 */
export async function drainBillingEntitlements(eventIds?: readonly string[]): Promise<void> {
  const requested = eventIds ? new Set(eventIds) : undefined
  const rows = await db.select().from(billingEntitlementOutbox)
    .where(isNull(billingEntitlementOutbox.deliveredAt))
    .orderBy(...(requested?.size
      ? [sql`case when ${inArray(billingEntitlementOutbox.eventId, [...requested])} then 0 else 1 end`]
      : []), asc(billingEntitlementOutbox.revision)).limit(100)
  let failure: unknown
  for (const receipt of rows) {
    try { await deliverBillingEntitlement(receipt) }
    catch (error) {
      if (!requested || requested.has(receipt.eventId)) { failure ??= error; continue }
      console.error('[billing] entitlement delivery pending', { eventId: receipt.eventId,
        name: error instanceof Error ? error.name : 'UnknownError' })
    }
  }
  if (failure) throw failure
  // A bounded scan may omit the caller's row. Only its own backlog (or a
  // caller-less sweep) asks Stripe to retry; foreign pending rows never do.
  if (rows.length === 100) {
    const ownPending = requested?.size
      ? (await db.select({ eventId: billingEntitlementOutbox.eventId }).from(billingEntitlementOutbox)
        .where(and(inArray(billingEntitlementOutbox.eventId, [...requested]), isNull(billingEntitlementOutbox.deliveredAt))).limit(1)).length > 0
      : false
    if (!requested || ownPending) throw new Error('billing_entitlement_delivery_backlog')
    console.warn('[billing] entitlement delivery backlog', { pending: rows.length })
  }
}

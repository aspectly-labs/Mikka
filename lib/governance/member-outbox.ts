import 'server-only'
import { randomUUID } from 'node:crypto'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { workspaceDb, workspaceTransactionKey } from '@/lib/workspace-db'
import { governanceMemberOutbox, organizationBillingAccounts, organizations, type MemberSeatRequest } from '@/lib/db/governance-schema'
import type { WorkspaceTransaction } from '@/lib/workspace-access'
import { armDueTimerAfterCommit } from '@/lib/due-timer'

export async function enqueueMemberLifecycle(tx: Pick<WorkspaceTransaction, 'insert' | 'select'>, workspaceId: string, userId: string, operation: 'suspend' | 'restore') {
  const { resolvePlatformBillingAccount } = await import('@/lib/billing/organization-account')
  const account = await resolvePlatformBillingAccount(workspaceId, tx)
  await tx.insert(governanceMemberOutbox).values({ id: randomUUID(), workspaceId, userId, operation,
    billingAccountWorkspaceId: account.accountWorkspaceId })
  armDueTimerAfterCommit(tx, 'audit-retention')
}

/** The same outbox, with no membership cleanup to perform. Legacy readers only
 * consume rows whose lifecycle deliveredAt is null, so they cannot restore bots
 * or discard this row's independent billing completion during a rollout. */
export async function enqueueBillingSeatSync(tx: Pick<WorkspaceTransaction, 'insert'>, accountWorkspaceId: string, userId: string) {
  const id = randomUUID()
  await tx.insert(governanceMemberOutbox).values({ id, workspaceId: accountWorkspaceId, userId, operation: 'seat_sync',
    deliveredAt: new Date(), billingAccountWorkspaceId: accountWorkspaceId })
  armDueTimerAfterCommit(tx, 'audit-retention')
  return id
}

export async function enqueueWorkspaceSeatSync(tx: Pick<WorkspaceTransaction, 'insert' | 'select'>, workspaceId: string, userId: string) {
  const { resolvePlatformBillingAccount } = await import('@/lib/billing/organization-account')
  const account = await resolvePlatformBillingAccount(workspaceId, tx)
  return enqueueBillingSeatSync(tx, account.accountWorkspaceId, userId)
}

export async function enqueueOrganizationSeatSync(tx: Pick<WorkspaceTransaction, 'insert' | 'select'>, organizationId: string, userId: string, affectedWorkspaceIds: readonly string[] = []) {
  const [account] = await tx.select({ workspaceId: organizationBillingAccounts.workspaceId }).from(organizationBillingAccounts)
    .innerJoin(organizations, eq(organizations.id, organizationBillingAccounts.organizationId))
    .where(and(eq(organizationBillingAccounts.organizationId, organizationId), isNull(organizations.archivedAt))).limit(1)
  for (const id of new Set(account ? [account.workspaceId] : affectedWorkspaceIds)) await enqueueBillingSeatSync(tx, id, userId)
}

type PendingMemberIntent = {
  id: string
  deliveredAt: Date | null
  billingDeliveredAt: Date | null
  billingAccountWorkspaceId: string | null
  seatRequest: MemberSeatRequest | null
}

/** Revocation commits before Stripe I/O. Lifecycle and billing completion live
 * on the same durable intent; an old reader's lifecycle ACK cannot lose billing. */
export async function drainMemberLifecycleOutbox(workspaceId: string, userId: string, attemptedBillingAccounts?: Set<string>) {
  const pending = await workspaceDb.transaction(async tx => {
    await tx.execute(sql`select id from mikka_workspaces where id=${workspaceId} for share`)
    const key = `governance-member:${workspaceId}:${userId}`
    const lock = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${key},0)) as acquired`)
    if (!lock.rows[0]?.acquired) return []
    const { rows } = await tx.execute<PendingMemberIntent>(sql`select id,"deliveredAt","billingDeliveredAt","billingAccountWorkspaceId","seatRequest"
      from mikka_governance_member_outbox where "workspaceId"=${workspaceId} and "userId"=${userId}
        and ("deliveredAt" is null or "billingDeliveredAt" is null) order by "createdAt",id limit 100`)
    if (!rows.length) return []
    const lifecycle = rows.filter(row => row.deliveredAt === null)
    if (lifecycle.length) {
      const { rows: [member] } = await tx.execute<{ status: string }>(sql`select status from mikka_workspace_members
        where "workspaceId"=${workspaceId} and "userId"=${userId} for share`)
      const { releaseDepartingMember, restoreReturningMember } = await import('@/lib/workspace-admin/members')
      // A newer committed membership state wins over an older retry's request.
      if (member?.status === 'active') await restoreReturningMember(workspaceId, userId)
      else {
        const { pool } = await import('@/lib/db')
        await pool.query('update personal_access_tokens set "revokedAt"=now() where "userId"=$1 and "workspaceId"=$2 and "revokedAt" is null', [userId, workspaceId])
        await pool.query('update run_tokens t set "revokedAt"=now() from agent_runs r where r.id=t."runId" and t."userId"=$1 and r."workspaceId"=$2 and t."revokedAt" is null', [userId, workspaceId])
        await releaseDepartingMember(workspaceId, userId)
      }
      await tx.execute(sql`update mikka_governance_member_outbox set "deliveredAt"=now() where id in ${lifecycle.map(row => row.id)}`)
    }
    const billing = rows.filter(row => row.billingDeliveredAt === null)
    // Rows written by the previous release have no account binding. Bind once
    // before sending HTTP; any frozen provider request retains its original scope.
    for (const row of billing.filter(row => row.billingAccountWorkspaceId === null)) {
      const { resolvePlatformBillingAccount } = await import('@/lib/billing/organization-account')
      row.billingAccountWorkspaceId = row.seatRequest?.accountWorkspaceId ?? (await resolvePlatformBillingAccount(workspaceId, tx)).accountWorkspaceId
      await tx.update(governanceMemberOutbox).set({ billingAccountWorkspaceId: row.billingAccountWorkspaceId })
        .where(eq(governanceMemberOutbox.id, row.id))
    }
    return billing
  })
  // SCIM may own the outer Workspace transaction. Its COMMIT preserves the
  // intent for maintenance; a provider call must never escape the lease early.
  if (!pending.length || workspaceTransactionKey() !== null) return
  const { syncPerSeatSubscriptionQuantity } = await import('@/lib/billing/seat-sync')
  for (const accountId of new Set(pending.map(row => row.billingAccountWorkspaceId!))) {
    if (attemptedBillingAccounts?.has(accountId)) continue
    attemptedBillingAccounts?.add(accountId)
    try {
      await syncPerSeatSubscriptionQuantity(accountId)
    } catch (error) {
      // Membership is already committed and revoked. Keep its intent retryable.
      console.error('[billing] member seat synchronization pending', { name: error instanceof Error ? error.name : 'UnknownError' })
    }
  }
}

/** Bounded background retry through the existing maintenance timer. Backoff
 * keeps a failed account from occupying the first batch on every pass. */
export async function retryMemberLifecycleOutbox() {
  const { workspacePool } = await import('@/lib/workspace-db')
  const { rows } = await workspacePool.query<{ workspaceId: string; userId: string }>(`select "workspaceId","userId" from mikka_governance_member_outbox
    where "deliveredAt" is null or ("billingDeliveredAt" is null and ("billingLastAttemptAt" is null or "billingLastAttemptAt" <= now()-interval '30 seconds'))
    group by "workspaceId","userId" order by bool_or("deliveredAt" is null) desc,
      min(coalesce("billingLastAttemptAt",'-infinity'::timestamptz)), min("createdAt"),"workspaceId","userId" limit 50`)
  const attemptedBillingAccounts = new Set<string>()
  for (const row of rows) await drainMemberLifecycleOutbox(row.workspaceId, row.userId, attemptedBillingAccounts)
  return rows.length
}

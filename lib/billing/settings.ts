import 'server-only'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { workspaceBilling } from '@/lib/db/schema'
import { organizationBillingAccounts, organizationMembers } from '@/lib/db/governance-schema'
import { workspaceDb } from '@/lib/workspace-db'
import { requireWorkspace, WorkspaceError } from '@/lib/workspace-access'
import type { EnterprisePrincipal } from '@/lib/enterprise/principal'
import { autoRechargePolicy, saveAutoRechargePolicy } from './auto-recharge'
import { overagePolicy, readMonthlyOverageMicroUsd, saveOveragePolicy } from './overage'
import type { BillingReceiptsPolicyView, WorkspaceBillingSettingsView } from './contract'

/**
 * Financial receipts and billing emails are owned exclusively by Stripe Customer
 * Portal / Stripe Managed Payments (MoR). `billing_refund_receipts`
 * (`drizzle/20261110150012_billing_financial_receipts.sql`) is a webhook refund
 * reconciliation inbox, never an outbound email mailer or user toggle.
 */
const BILLING_RECEIPTS_POLICY: BillingReceiptsPolicyView = {
  receiptsManagedBy: 'stripe_portal',
  source: 'provider',
}

async function resolveWorkspaceBillingSettingsAuthority(
  actorId: string,
  workspaceId: string,
  principal?: EnterprisePrincipal,
) {
  z.uuid().parse(workspaceId)
  return workspaceDb.transaction(async tx => {
    const { workspace } = await requireWorkspace(tx, workspaceId, actorId, true, principal)
    const [orgPayer] = await tx
      .select({
        organizationId: organizationBillingAccounts.organizationId,
        accountWorkspaceId: organizationBillingAccounts.workspaceId,
      })
      .from(organizationBillingAccounts)
      .where(eq(organizationBillingAccounts.workspaceId, workspaceId))
      .limit(1)
    if (orgPayer) {
      const [orgOwner] = principal?.kind === 'pat'
        ? []
        : await tx
            .select({ userId: organizationMembers.userId })
            .from(organizationMembers)
            .where(and(
              eq(organizationMembers.organizationId, orgPayer.organizationId),
              eq(organizationMembers.userId, actorId),
              eq(organizationMembers.status, 'active'),
              eq(organizationMembers.role, 'owner'),
            ))
            .limit(1)
      return {
        accountWorkspaceId: orgPayer.accountWorkspaceId,
        canManageRecharge: Boolean(orgOwner),
      }
    }
    return {
      accountWorkspaceId: workspace.id,
      canManageRecharge: principal?.kind !== 'pat' && workspace.userId === actorId,
    }
  })
}

async function billingSettingsView(
  workspaceId: string,
  { accountWorkspaceId, canManageRecharge }: Awaited<ReturnType<typeof resolveWorkspaceBillingSettingsAuthority>>,
  saved: Partial<Pick<WorkspaceBillingSettingsView, 'autoRecharge' | 'overage'>> = {},
): Promise<WorkspaceBillingSettingsView> {
  const [billing] = await db.select({
    autoRechargeThreshold: workspaceBilling.autoRechargeThreshold,
    autoRechargeAmountPoints: workspaceBilling.autoRechargeAmountPoints,
    autoRechargeMonthlyCap: workspaceBilling.autoRechargeMonthlyCap,
    autoRechargeRevision: workspaceBilling.autoRechargeRevision,
    overageEnabled: workspaceBilling.overageEnabled,
    overageMonthlyCapPoints: workspaceBilling.overageMonthlyCapPoints,
    overageRevision: workspaceBilling.overageRevision,
  }).from(workspaceBilling).where(eq(workspaceBilling.workspaceId, accountWorkspaceId)).limit(1)
  return {
    workspaceId,
    accountWorkspaceId,
    canManageRecharge,
    ...BILLING_RECEIPTS_POLICY,
    receipts: BILLING_RECEIPTS_POLICY,
    autoRecharge: saved.autoRecharge ?? autoRechargePolicy(billing),
    overage: saved.overage ?? overagePolicy(billing, await readMonthlyOverageMicroUsd(accountWorkspaceId)),
  }
}

export async function readWorkspaceBillingSettings(
  actorId: string,
  workspaceId: string,
  principal?: EnterprisePrincipal,
): Promise<WorkspaceBillingSettingsView> {
  const authority = await resolveWorkspaceBillingSettingsAuthority(actorId, workspaceId, principal)
  return billingSettingsView(workspaceId, authority)
}

export async function writeWorkspaceAutoRecharge(
  actorId: string,
  workspaceId: string,
  rawPolicy: unknown,
  principal?: EnterprisePrincipal,
): Promise<WorkspaceBillingSettingsView> {
  const authority = await resolveWorkspaceBillingSettingsAuthority(actorId, workspaceId, principal)
  if (!authority.canManageRecharge) throw new WorkspaceError('workspaceAccessDenied')
  const autoRecharge = await saveAutoRechargePolicy(actorId, authority.accountWorkspaceId, rawPolicy)
  return billingSettingsView(workspaceId, authority, { autoRecharge })
}

export async function writeWorkspaceOveragePolicy(
  actorId: string,
  workspaceId: string,
  rawPolicy: unknown,
  principal?: EnterprisePrincipal,
): Promise<WorkspaceBillingSettingsView> {
  const authority = await resolveWorkspaceBillingSettingsAuthority(actorId, workspaceId, principal)
  if (!authority.canManageRecharge) throw new WorkspaceError('workspaceAccessDenied')
  const overage = await saveOveragePolicy(actorId, authority.accountWorkspaceId, rawPolicy)
  return billingSettingsView(workspaceId, authority, { overage })
}

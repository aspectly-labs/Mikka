import type { WorkspaceCapabilities } from '@/lib/governance/capabilities'
import type { BillingView, CreditBillingView, ResourceBudgetView, BudgetPeriod, BudgetScope } from './contract'
import type { CategorizedUsageSummary } from './usage-categories'

export type BillingScope = { kind: 'workspace' | 'organization'; id: string }
export type BillingBudgetInput = { scope: BudgetScope; scopeId: string; period: BudgetPeriod; limitPoints: number | null; warningPercent: number }
export type BillingManagementView = {
  scope: BillingScope & { name: string }
  account: { workspaceId: string; name: string } | null
  billing: BillingView | null
  credits: CreditBillingView | null
  canManagePayments: boolean
  canPurchasePlatform: boolean
  platformAccountWorkspaceId: string | null
  canManageRecharge: boolean
  canManageBudget: boolean
  capacity: {
    plan: 'free' | 'pro' | 'enterprise'
    hostedMaxInFlight: number
    activeHumanLimit: number | null
    /** Returned by servers that publish structured workspace capabilities. Older servers omit this field. */
    capabilities?: WorkspaceCapabilities
  }
  organizations: { id: string; name: string }[]
  organization: { id: string; name: string; role: 'owner' | 'admin'; accountWorkspaceId: string | null;
    canDesignate: boolean; accounts: { id: string; name: string; selectable: boolean }[] } | null
  budgetWorkspaceId: string | null
  workspaces: { id: string; name: string; canEdit: boolean }[]
  members: { id: string; name: string }[]
  resourceTargets: { id: string; kind: 'project' | 'thread'; visibility: string; ownerId: string }[]
  resourceTargetsAvailable: boolean
  budgets: ResourceBudgetView[]
  usage: { month: string; costMicroUsd: number; reservedMicroUsd: number; unknownCalls: number; externalUnknownRuns: number;
    /** Separated model and machine usage totals (ADR 2026-11-26-0300). Older servers omit this field. */
    categories?: CategorizedUsageSummary
    /** Returned when the existing hosted usage report entitlement is active. Older servers omit this field. */
    daily?: { date: string; costMicroUsd: number; reservedMicroUsd: number; unknownCalls: number }[]
    /** Details are read only for the selected actor and an entitled account. */
    memberDetail?: { id: string; models: { model: string; costMicroUsd: number; inputTokens: string; outputTokens: string; unknownCalls: number }[] }
    members: { id: string | null; name: string | null; costMicroUsd: number; unknownCalls: number }[] }
}
export type BillingManagementOperation = (
  | { action: 'budget'; workspaceId: string; budget: BillingBudgetInput }
  | { action: 'account'; workspaceId: string | null }
  | { action: 'recharge'; policy: { enabled: false; expectedRevision: number; thresholdPoints: number; amountPoints: 1000 | 2500 | 5000; monthlyCapPoints: number } }
  | { action: 'overage'; policy: { enabled: boolean; monthlyCapPoints: number | null; expectedRevision: number } }
  | { action: 'checkout'; priceId?: string }
  | { action: 'portal' }
  | { action: 'topup'; amount: number; locale: string }
) & { accountWorkspaceId?: string }

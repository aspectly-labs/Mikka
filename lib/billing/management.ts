import 'server-only'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { pool } from '@/lib/db'
import { workspaceDb } from '@/lib/workspace-db'
import { workspaces, workspaceMembers } from '@/lib/db/workspace-schema'
import { organizationBillingAccounts, organizationEntitlements, organizationMembers, organizations, organizationWorkspaces } from '@/lib/db/governance-schema'
import { workspaceEntitlements } from '@/lib/db/team-entitlements-schema'
import { resolveEntitlements } from '@/lib/governance/policy'
import { deploymentMode } from '@/lib/governance/edition'
import { getRuntimeConfig } from '@/lib/runtime-config'
import { jsonbTextSql } from '@/lib/primitives/jsonb-predicates'
import { requireWorkspace, WorkspaceError } from '@/lib/workspace-access'
import { requireOrganizationAdmin } from '@/lib/governance/organizations'
import type { EnterprisePrincipal } from '@/lib/enterprise/principal'
import { currentMonth, monthBounds, monthDays, usageMonth } from '@/lib/usage/month'
import { readBillingAccount, billingPortalUrl, planCheckoutUrl } from './service'
import { readCreditBillingAccount } from './history'
import { readBillingResourceTargets, readResourceBudgets } from './resource-budgets'
import { setWorkspaceBudget } from './budget-service'
import { saveAutoRechargePolicy } from './auto-recharge'
import { saveOveragePolicy } from './overage'
import { setOrganizationBillingAccount } from './organization-account'
import { pointsPurchaseUrl } from './points-purchase'
import { resolveAppOrigin } from '@/lib/auth-config'
import { withBasePath } from '@/lib/base-path'
import { ensureLegacyVerification } from '@/lib/abuse/runtime'
import { withBillingAuthority } from './authority'
import type { BillingManagementOperation, BillingManagementView, BillingScope } from './management-contract'
import { classifyUsageReceipt } from './usage-categories'
import { BILLING_MANAGEMENT_RECEIPTS_SQL, readBillingManagementUsageCategories, USAGE_BUCKET_ID_SQL } from './usage-categories-query'
import { runtimeEnv } from '@/lib/env/server'
import { BYOK_WEB_SEARCH_USAGE_LABEL } from '@/lib/search/types'

const billingScopeSchema = z.object({ kind: z.enum(['workspace', 'organization']), id: z.uuid() })

type WorkspaceTransaction = Parameters<Parameters<typeof workspaceDb.transaction>[0]>[0]

async function resolveBillingManagementContext(
  tx: WorkspaceTransaction,
  actorId: string,
  target: BillingScope,
  selectedWorkspaceId: string | null | undefined,
  principal: EnterprisePrincipal | undefined,
) {
  let scopeName = '', organizationId: string | null = null
  const workspace = target.kind === 'workspace' ? (await requireWorkspace(tx, target.id, actorId, true, principal)).workspace : null
  if (workspace) {
    scopeName = workspace.name
    const [link] = await tx.select({ id: organizationWorkspaces.organizationId }).from(organizationWorkspaces)
      .innerJoin(organizationMembers, and(eq(organizationMembers.organizationId, organizationWorkspaces.organizationId),
        eq(organizationMembers.userId, actorId), eq(organizationMembers.status, 'active')))
      .where(and(eq(organizationWorkspaces.workspaceId, target.id), inArray(organizationMembers.role, ['owner', 'admin']))).limit(1)
    organizationId = principal?.kind === 'pat' ? null : link?.id ?? null
  } else organizationId = target.id
  let organization: BillingManagementView['organization'] = null
  let linked: { id: string; name: string; ownerId: string; kind: string }[] = []
  if (organizationId) {
    const authority = await requireOrganizationAdmin(tx, organizationId, actorId)
    if (!scopeName) scopeName = authority.organization.name
    linked = await tx.select({ id: workspaces.id, name: workspaces.name, ownerId: workspaces.userId, kind: workspaces.kind }).from(organizationWorkspaces)
      .innerJoin(workspaces, eq(workspaces.id, organizationWorkspaces.workspaceId))
      .where(eq(organizationWorkspaces.organizationId, organizationId)).orderBy(asc(workspaces.name))
    const [account] = await tx.select({ workspaceId: organizationBillingAccounts.workspaceId }).from(organizationBillingAccounts).where(eq(organizationBillingAccounts.organizationId, organizationId)).limit(1)
    organization = { id: organizationId, name: authority.organization.name, role: authority.membership.role as 'owner' | 'admin',
      accountWorkspaceId: account?.workspaceId ?? null, canDesignate: false, accounts: [] }
  }
  const available = workspace
    ? [{ id: workspace.id, name: workspace.name, ownerId: workspace.userId, kind: workspace.kind }]
    : linked
  const accountId = target.kind === 'organization' ? organization?.accountWorkspaceId ?? null : target.id
  const allIds = [...new Set([...available.map(row => row.id), ...linked.map(row => row.id)])]
  const memberships = allIds.length ? await tx.select({ workspaceId: workspaceMembers.workspaceId, role: workspaceMembers.role }).from(workspaceMembers)
    .where(and(inArray(workspaceMembers.workspaceId, allIds), eq(workspaceMembers.userId, actorId), eq(workspaceMembers.status, 'active'))) : []
  const administrable = new Set(memberships.filter(row => row.role === 'admin').map(row => row.workspaceId))
  if (organization) {
    organization.canDesignate = organization.role === 'owner' && (!organization.accountWorkspaceId || administrable.has(organization.accountWorkspaceId))
    organization.accounts = linked.filter(row => row.kind === 'team').map(row => ({ id: row.id, name: row.name, selectable: administrable.has(row.id) }))
  }
  const budgetWorkspaceId = selectedWorkspaceId ?? accountId ?? available[0]?.id ?? null
  if (budgetWorkspaceId && !available.some(row => row.id === budgetWorkspaceId)) throw new WorkspaceError('workspaceAccessDenied')
  const members = budgetWorkspaceId ? await tx.select({ id: workspaceMembers.userId, name: workspaceMembers.name }).from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, budgetWorkspaceId), eq(workspaceMembers.status, 'active'))).orderBy(asc(workspaceMembers.name)) : []
  const account = accountId ? [...available, ...linked].find(row => row.id === accountId) : null
  if (accountId && !account) throw new WorkspaceError('workspaceAccessDenied')
  const [grantLink] = accountId ? await tx.select({ id: organizationWorkspaces.organizationId }).from(organizationWorkspaces).where(eq(organizationWorkspaces.workspaceId, accountId)).limit(1) : []
  const entitlementOrganizationId = grantLink?.id ?? organizationId
  const [localGrant] = accountId ? await tx.select().from(workspaceEntitlements).where(eq(workspaceEntitlements.workspaceId, accountId)).limit(1) : []
  const [orgGrant] = entitlementOrganizationId ? await tx.select().from(organizationEntitlements).where(eq(organizationEntitlements.organizationId, entitlementOrganizationId)).limit(1) : []
  const effective = resolveEntitlements({
    mode: deploymentMode(),
    kind: account?.kind === 'personal' ? 'personal' : 'team',
    grants: [localGrant, orgGrant],
    capabilityOverrides: getRuntimeConfig('planEntitlementOverrides'),
  })
  const [designation] = accountId ? await tx.select({ organizationId: organizationBillingAccounts.organizationId }).from(organizationBillingAccounts).where(eq(organizationBillingAccounts.workspaceId, accountId)).limit(1) : []
  const canManageRecharge = Boolean(account && (designation ? organization?.id === designation.organizationId && organization.role === 'owner' : account.ownerId === actorId))
  const memberCount = target.kind === 'organization'
    ? (await tx.select({ n: sql<number>`count(*)::int` }).from(organizationMembers).where(and(eq(organizationMembers.organizationId, target.id), eq(organizationMembers.status, 'active'))))[0]?.n ?? 0 : members.length
  const organizationChoices = principal?.kind === 'pat' ? [] : await tx.select({ id: organizations.id, name: organizations.name }).from(organizations)
    .innerJoin(organizationMembers, eq(organizationMembers.organizationId, organizations.id))
    .where(and(eq(organizationMembers.userId, actorId), eq(organizationMembers.status, 'active'), inArray(organizationMembers.role, ['owner', 'admin']), isNull(organizations.archivedAt))).orderBy(asc(organizations.name))
  const [payer] = target.kind === 'workspace' ? await tx.select({ id: organizationBillingAccounts.workspaceId }).from(organizationWorkspaces)
    .innerJoin(organizationBillingAccounts, eq(organizationBillingAccounts.organizationId, organizationWorkspaces.organizationId)).where(eq(organizationWorkspaces.workspaceId, target.id)).limit(1) : []
  const platformAccountWorkspaceId = target.kind === 'workspace' ? payer?.id ?? target.id : accountId
  const attributionMembers = target.kind === 'organization' ? await tx.select({ id: organizationMembers.userId, name: organizationMembers.name }).from(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, target.id), eq(organizationMembers.status, 'active'))) : members
  return {
    scopeName, organization, available, accountId, administrable, budgetWorkspaceId, members, account,
    effective, canManageRecharge, memberCount, organizationChoices, platformAccountWorkspaceId, attributionMembers,
  }
}

type MemberModel = NonNullable<BillingManagementView['usage']['memberDetail']>['models'][number]

// Frozen credits use the native login identity. A managed machine receipt resolves
// only the runtime lane, so a connected subscription or key still counts once.
const identity = `r."agentDefinition"->'executionIdentity'`
const modelAccount = `${identity}->'billingAccount'->'model'`
const runtimeAccount = `${identity}->'billingAccount'->'runtime'`
const externalUnknownRunsSql = `select count(*)::int count from agent_runs r
  where r."workspaceId"=any($5::uuid[]) and r."createdAt">=$1 and r."createdAt"<$2
  and ${jsonbTextSql(identity, 'version')} in ('1','2') and (
    (${jsonbTextSql(modelAccount, 'amount')}='provider_unknown' and (
      ${jsonbTextSql(modelAccount, 'kind')} is distinct from 'native_login'
      or jsonb_typeof(r."agentDefinition"->'credits'->'model') is distinct from 'string'
      or trim(${jsonbTextSql(`r."agentDefinition"->'credits'`, 'model')})=''))
    or (${jsonbTextSql(runtimeAccount, 'amount')}='provider_unknown' and (
      ${jsonbTextSql(runtimeAccount, 'kind')} is distinct from 'e2b' or not exists (
        select 1 from hosted_usage u where ${BILLING_MANAGEMENT_RECEIPTS_SQL}
        and u."usageRunId"=r.id and coalesce(u."usageWorkspaceId",u."workspaceId")=r."workspaceId"
        and (u."executionOwnerId" is null or u."executionOwnerId"=r."userId")
        and u.id like 'machine:e2b:%' and u.model like 'machine/e2b-_%'
      )))
  )`

async function readBillingManagementSummary(
  target: BillingScope,
  context: Awaited<ReturnType<typeof resolveBillingManagementContext>>,
  month: string,
  usageMemberId: string | null | undefined,
): Promise<BillingManagementView> {
  const {
    scopeName, organization, available, accountId, administrable, budgetWorkspaceId, members, account,
    effective, canManageRecharge, memberCount, organizationChoices, platformAccountWorkspaceId, attributionMembers,
  } = context
  const { start, end } = monthBounds(month)
  const usageIds = available.map(row => row.id)
  const dayExpression = `to_char("createdAt" at time zone 'UTC','YYYY-MM-DD')`
  const usageGrouping = effective.usageExport ? `grouping sets (("actorId"), (${dayExpression}))` : '"actorId"'
  const usageParams = [start, end, target.kind === 'organization', accountId, usageIds]
  const [billing, credits, budgets, totals, external, policies, memberModels, categories] = await Promise.all([
    accountId ? readBillingAccount(accountId, runtimeEnv(), memberCount) : null,
    accountId ? readCreditBillingAccount(accountId) : null,
    budgetWorkspaceId ? readResourceBudgets(pool, [budgetWorkspaceId]) : [],
    pool.query<{ id: string | null; day: string | null; cost: number; held: number; unknown: number }>(`select "actorId" id,
      ${effective.usageExport ? dayExpression : 'null::text'} AS "day",
      coalesce(sum("costMicroUsd") filter(where state='settled'),0)::float8 cost,
      coalesce(sum(coalesce("costMicroUsd","holdMicroUsd")) filter(where state in ('pending','unknown')),0)::float8 held,
      count(*) filter(where state='unknown' or (state='settled' and "costMicroUsd" is null))::int unknown
      from hosted_usage where ${BILLING_MANAGEMENT_RECEIPTS_SQL}
      group by ${usageGrouping}
      order by cost desc, id asc nulls last`,
      usageParams),
    pool.query<{ count: number }>(externalUnknownRunsSql, usageParams),
    pool.query<{ available: boolean }>(`select to_regclass('resource_access_policies') is not null available`),
    usageMemberId && effective.usageExport
      ? pool.query<MemberModel & { id: string }>(`select ${USAGE_BUCKET_ID_SQL} as id,
        case when to_jsonb(u)->>'byokWebSearch'='true' then $7::text else model end as model,
        coalesce(sum("costMicroUsd"),0)::float8 as "costMicroUsd",
        coalesce(sum("inputTokens"),0)::text as "inputTokens", coalesce(sum("outputTokens"),0)::text as "outputTokens",
        count(*) filter (where "costMicroUsd" is null)::int as "unknownCalls"
        from hosted_usage u where ${BILLING_MANAGEMENT_RECEIPTS_SQL} and "actorId"=$6 and state='settled'
        group by 1, 2 order by "costMicroUsd" desc, model`, [...usageParams, usageMemberId, BYOK_WEB_SEARCH_USAGE_LABEL])
      : null,
    readBillingManagementUsageCategories(pool, {
      start,
      end,
      isOrganization: target.kind === 'organization',
      accountId,
      usageIds,
    }),
  ])
  const resources = budgetWorkspaceId && policies.rows[0]?.available ? await readBillingResourceTargets(pool, budgetWorkspaceId) : []
  // A null day is the member grouping (including historical unattributed calls).
  const byMember = totals.rows.filter(row => row.day === null)
  const byDay = new Map(totals.rows.filter(row => row.day !== null).map(row => [row.day, row]))
  const names = new Map(attributionMembers.map(member => [member.id, member.name]))
  return { scope: { ...target, name: scopeName! }, account: account ? { workspaceId: account.id, name: account.name } : null,
    billing, credits, organizations: organizationChoices, platformAccountWorkspaceId, canPurchasePlatform: accountId === platformAccountWorkspaceId, canManagePayments: Boolean(accountId && administrable.has(accountId)), canManageRecharge,
    canManageBudget: Boolean(budgetWorkspaceId && administrable.has(budgetWorkspaceId)), organization,
    capacity: { plan: effective.plan, hostedMaxInFlight: effective.hostedMaxInFlight, activeHumanLimit: effective.activeHumanLimit, capabilities: effective.capabilities },
    budgetWorkspaceId, workspaces: available.map(row => ({ id: row.id, name: row.name, canEdit: administrable.has(row.id) })), members,
    resourceTargets: resources, resourceTargetsAvailable: Boolean(policies.rows[0]?.available), budgets,
    usage: { month, costMicroUsd: byMember.reduce((sum, row) => sum + row.cost, 0), reservedMicroUsd: byMember.reduce((sum, row) => sum + row.held, 0),
      unknownCalls: byMember.reduce((sum, row) => sum + row.unknown, 0), externalUnknownRuns: external.rows[0]?.count ?? 0,
      categories,
      daily: effective.usageExport ? monthDays(month).map(date => {
        const row = byDay.get(date)
        return { date, costMicroUsd: row?.cost ?? 0, reservedMicroUsd: row?.held ?? 0, unknownCalls: row?.unknown ?? 0 }
      }) : undefined,
      memberDetail: usageMemberId && memberModels ? { id: usageMemberId,
        models: memberModels.rows.flatMap(({ id, ...row }) => classifyUsageReceipt({ id, model: row.model }) === 'model' ? [row] : []),
      } : undefined,
      members: byMember.map(row => ({ id: row.id, name: row.id ? names.get(row.id) ?? null : null, costMicroUsd: row.cost, unknownCalls: row.unknown })) } }
}

/** Finance metadata only. Never reads a title, prompt, output, file or credential reference. */
export async function billingManagementView(actorId: string, target: BillingScope, selectedWorkspaceId?: string | null,
  principal?: EnterprisePrincipal, usageMemberId?: string | null, requestedMonth?: string | null): Promise<BillingManagementView> {
  billingScopeSchema.parse(target)
  if (selectedWorkspaceId) z.uuid().parse(selectedWorkspaceId)
  if (usageMemberId != null) z.string().min(1).max(256).parse(usageMemberId)
  const month = requestedMonth != null ? usageMonth.parse(requestedMonth) : currentMonth()
  if (target.kind === 'workspace') {
    await workspaceDb.transaction(tx => requireWorkspace(tx, target.id, actorId, true, principal))
    await ensureLegacyVerification(target.id)
  }
  return workspaceDb.transaction(async tx => {
    const context = await resolveBillingManagementContext(tx, actorId, target, selectedWorkspaceId, principal)
    return readBillingManagementSummary(target, context, month, usageMemberId)
  })
}

const operation = z.discriminatedUnion('action', [
  z.object({ action: z.literal('budget'), workspaceId: z.uuid(), budget: z.unknown() }).strict(),
  z.object({ action: z.literal('account'), workspaceId: z.uuid().nullable() }).strict(),
  z.object({ action: z.literal('recharge'), policy: z.unknown(), accountWorkspaceId: z.uuid() }).strict(),
  z.object({ action: z.literal('overage'), policy: z.unknown(), accountWorkspaceId: z.uuid() }).strict(),
  z.object({ action: z.literal('checkout'), accountWorkspaceId: z.uuid(), priceId: z.string().regex(/^price_[A-Za-z0-9_]+$/).optional() }).strict(),
  z.object({ action: z.literal('portal'), accountWorkspaceId: z.uuid() }).strict(),
  z.object({ action: z.literal('topup'), amount: z.number(), locale: z.enum(['en', 'zh-CN']), accountWorkspaceId: z.uuid() }).strict(),
])

export async function mutateBillingManagement(actorId: string, target: BillingScope, raw: BillingManagementOperation | unknown, principal?: EnterprisePrincipal) {
  const value = operation.parse(raw)
  const current = await billingManagementView(actorId, target, value.action === 'budget' ? value.workspaceId : undefined, principal)
  if (value.action === 'account') {
    if (!current.organization?.canDesignate || (value.workspaceId && !current.organization.accounts.some(row => row.id === value.workspaceId && row.selectable))) throw new WorkspaceError('workspaceAccessDenied')
    return setOrganizationBillingAccount(actorId, current.organization.id, value.workspaceId)
  }
  if (value.action === 'budget') {
    if (!current.canManageBudget) throw new WorkspaceError('workspaceAccessDenied')
    return setWorkspaceBudget(actorId, value.workspaceId, value.budget)
  }
  if (!current.account) throw new WorkspaceError('billingNoSubscription')
  if (value.accountWorkspaceId !== current.account.workspaceId) throw new WorkspaceError('billingPolicyChanged')
  if (value.action === 'recharge') {
    if (!current.canManageRecharge) throw new WorkspaceError('workspaceAccessDenied')
    return saveAutoRechargePolicy(actorId, current.account.workspaceId, value.policy)
  }
  if (value.action === 'overage') {
    if (!current.canManageRecharge) throw new WorkspaceError('workspaceAccessDenied')
    return saveOveragePolicy(actorId, current.account.workspaceId, value.policy)
  }
  if (!current.canManagePayments) throw new WorkspaceError('workspaceAccessDenied')
  if (value.action !== 'portal' && !current.canPurchasePlatform) throw new WorkspaceError('billingPolicyChanged')
  const accountId = current.account.workspaceId
  return withBillingAuthority(actorId, accountId, async () => {
    if (value.action === 'topup') return pointsPurchaseUrl(actorId, accountId, value.amount, value.locale)
    const origin = resolveAppOrigin(runtimeEnv())
    if (!origin) throw new WorkspaceError('billingNotConfigured')
    const back = new URL(withBasePath('/settings'), origin)
    back.searchParams.set('section', 'billing'); back.searchParams.set('workspace', accountId); back.searchParams.set('billing_return', '1')
    return value.action === 'portal' ? billingPortalUrl(actorId, accountId, back.href)
      : planCheckoutUrl(actorId, accountId, back.href, fetch, runtimeEnv(), value.priceId)
  }, { organizationId: target.kind === 'organization' ? target.id : undefined, ownPlatformAccount: value.action !== 'portal', principal })
}

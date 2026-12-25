import 'server-only'
/**
 * Server-side workspace eligibility checks for promotional billing offers.
 */
import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { z } from 'zod'
import { abuseLimits } from '@/lib/abuse/policy'
import { runtimeEnv, type EnvMap } from '@/lib/env'
import { PLAN_CHECKOUT_RECEIPT_PREDICATE_SQL, planCheckoutReceiptPredicate } from './plan-checkout-receipt'

interface OrganizationBillingScopeRow {
  organizationArchived: boolean
  accountWorkspaceId: string | null
}

interface OfferEligibilityRow {
  hasPriorSubscription: boolean
  hasPriorGrant: boolean
  hasCheckoutRequest: boolean
  cardClaimedElsewhere: boolean
  unpaid24hMicroUsd: number
}

export interface DrizzleExecuteLike {
  execute: (query: ReturnType<typeof sql>) => Promise<{ rows: unknown[] }>
}

interface WorkspaceOfferEligibilityOptions {
  env?: EnvMap
  queryPool?: Pick<Pool, 'query'>
  queryTx?: DrizzleExecuteLike
  workspacePool?: Pick<Pool, 'query'>
  /** Skip workspacePool org-scope read when caller already holds `withBillingAuthority(..., { ownPlatformAccount: true })`. */
  skipOrgScopeCheck?: boolean
  /** Open unexpired Checkout sessions created for this exact offer ID remain consistent with catalog display. */
  matchingOfferId?: string | null
}

async function resolveOfferBillingWorkspaceId(
  workspaceId: string,
  options: WorkspaceOfferEligibilityOptions,
): Promise<string | null> {
  if (options.skipOrgScopeCheck) return workspaceId
  const targetWorkspacePool = options.workspacePool ?? (await import('@/lib/workspace-db')).workspacePool
  const { rows: [orgScope] } = await targetWorkspacePool.query<OrganizationBillingScopeRow>(
    `SELECT
      (o.id IS NULL OR o."archivedAt" IS NOT NULL) AS "organizationArchived",
      oba."workspaceId" AS "accountWorkspaceId"
    FROM mikka_organization_workspaces ow
    LEFT JOIN mikka_organizations o ON o.id = ow."organizationId"
    LEFT JOIN mikka_organization_billing_accounts oba ON oba."organizationId" = ow."organizationId"
    WHERE ow."workspaceId" = $1
    LIMIT 1`,
    [workspaceId],
  )
  if (orgScope?.organizationArchived) return null
  const accountWorkspaceId = orgScope?.accountWorkspaceId ?? null
  if (accountWorkspaceId !== null && accountWorkspaceId !== workspaceId) return null
  return accountWorkspaceId ?? workspaceId
}

async function queryOfferEligibilityRow(
  billingWorkspaceId: string,
  matchingOfferId: string | null,
  options: WorkspaceOfferEligibilityOptions,
): Promise<OfferEligibilityRow | undefined> {
  if (options.queryTx) {
    const result = await options.queryTx.execute(sql`
      SELECT
        EXISTS(
          SELECT 1 FROM workspace_billing
          WHERE "workspaceId"=${billingWorkspaceId}
            AND ("stripeSubscriptionId" IS NOT NULL
              OR "billingInvoiceId" IS NOT NULL
              OR "billingRevision">0
              OR COALESCE(status,'')<>'')
        ) AS "hasPriorSubscription",
        EXISTS(
          SELECT 1 FROM workspace_credit_grants
          WHERE "workspaceId"=${billingWorkspaceId}
            AND (bucket='plan' OR reason IN ('subscription','intro_offer','intro_period'))
        ) AS "hasPriorGrant",
        EXISTS(
          SELECT 1 FROM billing_checkout_requests
          WHERE "workspaceId"=${billingWorkspaceId}
            AND "closedAt" IS NULL
            AND "expiresAt" > now()
            AND ${planCheckoutReceiptPredicate}
            AND (${matchingOfferId}::text IS NULL OR COALESCE(params->'metadata'->>'mikka_offer_id', '') <> ${matchingOfferId})
        ) AS "hasCheckoutRequest",
        EXISTS(
          SELECT 1 FROM hosted_verifications v
          JOIN hosted_card_claims c ON c.fingerprint=v.fingerprint
          WHERE v."workspaceId"=${billingWorkspaceId}
            AND v.fingerprint IS NOT NULL
            AND c."workspaceId"<>${billingWorkspaceId}
        ) AS "cardClaimedElsewhere",
        COALESCE((
          SELECT sum("unpaidMicroUsd"+CASE WHEN state IN ('pending','unknown') THEN "reservedUnpaid" ELSE 0 END)
          FROM hosted_usage
          WHERE "createdAt">now()-interval '24 hours'
        ),0)::float8 AS "unpaid24hMicroUsd"
    `)
    return result.rows[0] as OfferEligibilityRow | undefined
  }
  const targetPool = options.queryPool ?? (await import('@/lib/db')).pool
  const { rows } = await targetPool.query<OfferEligibilityRow>(
    `SELECT
      EXISTS(
        SELECT 1 FROM workspace_billing
        WHERE "workspaceId"=$1
          AND ("stripeSubscriptionId" IS NOT NULL
            OR "billingInvoiceId" IS NOT NULL
            OR "billingRevision">0
            OR COALESCE(status,'')<>'')
      ) AS "hasPriorSubscription",
      EXISTS(
        SELECT 1 FROM workspace_credit_grants
        WHERE "workspaceId"=$1
          AND (bucket='plan' OR reason IN ('subscription','intro_offer','intro_period'))
      ) AS "hasPriorGrant",
      EXISTS(
        SELECT 1 FROM billing_checkout_requests
        WHERE "workspaceId"=$1
          AND "closedAt" IS NULL
          AND "expiresAt" > now()
          AND ${PLAN_CHECKOUT_RECEIPT_PREDICATE_SQL}
          AND ($2::text IS NULL OR COALESCE(params->'metadata'->>'mikka_offer_id', '') <> $2)
      ) AS "hasCheckoutRequest",
      EXISTS(
        SELECT 1 FROM hosted_verifications v
        JOIN hosted_card_claims c ON c.fingerprint=v.fingerprint
        WHERE v."workspaceId"=$1
          AND v.fingerprint IS NOT NULL
          AND c."workspaceId"<>$1
      ) AS "cardClaimedElsewhere",
      COALESCE((
        SELECT sum("unpaidMicroUsd"+CASE WHEN state IN ('pending','unknown') THEN "reservedUnpaid" ELSE 0 END)
        FROM hosted_usage
        WHERE "createdAt">now()-interval '24 hours'
      ),0)::float8 AS "unpaid24hMicroUsd"`,
    [billingWorkspaceId, matchingOfferId],
  )
  return rows[0]
}

/**
 * Server-side promotional offer eligibility check for a workspace.
 *
 * Fails closed (`false`) unless ALL conditions hold:
 * 1. Valid workspace UUID;
 * 2. Workspace is not bound to an archived organization or an organization with
 *    a different designated billing account (per `lib/billing/authority.ts`);
 * 3. No prior or current Stripe subscription history on `workspace_billing`,
 *    no prior plan or intro grant in `workspace_credit_grants`, and no open
 *    unexpired non-matching subscription Checkout request in `billing_checkout_requests` on
 *    the effective billing account workspace;
 * 4. No cross-workspace card fingerprint reuse signal and platform not paused
 *    under the 24-hour unpaid spend abuse ceiling.
 */
export async function checkWorkspaceOfferEligibility(
  workspaceId: string,
  options: WorkspaceOfferEligibilityOptions = {},
): Promise<boolean> {
  if (!z.uuid().safeParse(workspaceId).success) return false
  const env = options.env ?? runtimeEnv()
  try {
    const billingWorkspaceId = await resolveOfferBillingWorkspaceId(workspaceId, options)
    if (!billingWorkspaceId) return false
    const row = await queryOfferEligibilityRow(billingWorkspaceId, options.matchingOfferId ?? null, options)
    if (!row) return false
    if (
      row.hasPriorSubscription
      || row.hasPriorGrant
      || row.hasCheckoutRequest
      || row.cardClaimedElsewhere
    ) return false
    return row.unpaid24hMicroUsd < abuseLimits(env).dailyMicroUsd
  } catch (error) {
    console.error('[billing] offer eligibility check failed', {
      name: error instanceof Error ? error.name : 'UnknownError',
    })
    return false
  }
}

export async function evaluateOfferEligibility(
  workspaceId: string,
  check: (workspaceId: string) => Promise<boolean> | boolean,
): Promise<boolean> {
  try {
    return Boolean(await check(workspaceId))
  } catch (error) {
    console.error('[billing] offer eligibility callback failed', {
      name: error instanceof Error ? error.name : 'UnknownError',
    })
    return false
  }
}

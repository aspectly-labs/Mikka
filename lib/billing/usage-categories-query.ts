import 'server-only'
import {
  aggregateUsageCategoryBuckets,
  classifyUsageReceipt,
  type CategorizedUsageSummary,
  type UsageCategoryBucketRow,
} from './usage-categories'

type Queryable = {
  query<R>(text: string, values?: readonly unknown[]): Promise<{ rows: R[] }>
}

// Keep only the receipt namespace needed by classifyUsageReceipt when grouping by model.
export const USAGE_BUCKET_ID_SQL = `CASE
  WHEN id LIKE 'machine:e2b:%' THEN 'machine:e2b:'
  WHEN id LIKE 'machine:%' THEN 'machine:'
  ELSE ''
END`

const CATEGORY_BUCKETS_SELECT_SQL = `SELECT
  ${USAGE_BUCKET_ID_SQL} AS id,
  model,
  state,
  COALESCE("billingSource", 'credits') AS "billingSource",
  count(*)::int AS receipts,
  count(*) FILTER (WHERE state <> 'settled' OR "costMicroUsd" IS NULL)::int AS "unpricedReceipts",
  coalesce(sum("costMicroUsd") FILTER (WHERE state = 'settled' AND "costMicroUsd" IS NOT NULL), 0)::float8 AS "costMicroUsd",
  coalesce(sum(
    CASE
      WHEN state = 'settled' AND "costMicroUsd" IS NOT NULL AND "platformMicroUsd" IS NOT NULL
      THEN greatest("costMicroUsd" - least("costMicroUsd", greatest("platformMicroUsd", 0)), 0)
      ELSE 0
    END
  ), 0)::float8 AS "chargedMicroUsd",
  coalesce(sum(
    CASE
      WHEN state = 'settled' AND "costMicroUsd" IS NOT NULL AND "platformMicroUsd" IS NOT NULL
      THEN least("costMicroUsd", greatest("platformMicroUsd", 0))
      ELSE 0
    END
  ), 0)::float8 AS "coveredMicroUsd",
  coalesce(sum("costMicroUsd") FILTER (WHERE state = 'settled' AND "costMicroUsd" IS NOT NULL AND "platformMicroUsd" IS NULL), 0)::float8 AS "fundingUnknownMicroUsd",
  coalesce(sum("inputTokens"), 0)::float8 AS "inputTokens",
  coalesce(sum("outputTokens"), 0)::float8 AS "outputTokens",
  coalesce(sum(
    CASE
      WHEN jsonb_typeof("machineCompute") = 'object' AND ("machineCompute"->>'activeSeconds') ~ '^[0-9]+(\\.[0-9]+)?$'
        THEN ("machineCompute"->>'activeSeconds')::float8
      WHEN jsonb_typeof("machineCompute") = 'object' AND ("machineCompute"->>'provisionedMs') ~ '^[0-9]+(\\.[0-9]+)?$'
        THEN ("machineCompute"->>'provisionedMs')::float8 / 1000.0
      ELSE 0
    END
  ), 0)::float8 AS "activeSeconds"
FROM hosted_usage`

const CATEGORY_BUCKETS_GROUP_BY_SQL = ' GROUP BY 1, 2, 3, 4'

export const BILLING_MANAGEMENT_RECEIPTS_SQL = `"createdAt" >= $1 AND "createdAt" < $2 AND state <> 'failed'
  AND COALESCE("billingSource", 'credits') = 'credits'
  AND ($3::boolean AND "workspaceId" = $4::uuid OR NOT $3::boolean AND coalesce("usageWorkspaceId", "workspaceId") = any($5::uuid[]))`

const BILLING_MANAGEMENT_CATEGORIES_SQL =
  `${CATEGORY_BUCKETS_SELECT_SQL} WHERE ${BILLING_MANAGEMENT_RECEIPTS_SQL}${CATEGORY_BUCKETS_GROUP_BY_SQL}`

const GOVERNANCE_USAGE_CATEGORIES_SQL =
  CATEGORY_BUCKETS_SELECT_SQL +
  ' WHERE "workspaceId" = $1 AND "createdAt" >= $2 AND "createdAt" < $3' +
  ' AND state = \'settled\'' +
  ' AND COALESCE("billingSource", \'credits\') = \'credits\'' +
  CATEGORY_BUCKETS_GROUP_BY_SQL

function summarizeRows(rows: readonly UsageCategoryBucketRow[]): CategorizedUsageSummary {
  return aggregateUsageCategoryBuckets(
    rows.map(row => ({
      category: classifyUsageReceipt(row),
      row,
    })),
  )
}

/**
 * Reads 2-category (`model` / `machine`) usage totals for the
 * Billing Management view (`GET /api/workspaces/[workspaceId]/billing`,
 * `GET /api/organizations/[organizationId]/billing`, `GET /api/mobile/billing`).
 */
export async function readBillingManagementUsageCategories(
  queryable: Queryable,
  input: {
    start: Date
    end: Date
    isOrganization: boolean
    accountId: string | null
    usageIds: readonly string[]
  },
): Promise<CategorizedUsageSummary> {
  const { rows } = await queryable.query<UsageCategoryBucketRow>(
    BILLING_MANAGEMENT_CATEGORIES_SQL,
    [input.start, input.end, input.isOrganization, input.accountId, [...input.usageIds]],
  )
  return summarizeRows(rows)
}

/**
 * Reads settled 2-category (`model` / `machine`) usage totals for the
 * Workspace Governance usage report (`GET /api/workspaces/[workspaceId]/governance/usage`).
 */
export async function readGovernanceUsageCategories(
  queryable: Queryable,
  input: {
    workspaceId: string
    from: Date
    to: Date
  },
): Promise<CategorizedUsageSummary> {
  const { rows } = await queryable.query<UsageCategoryBucketRow>(
    GOVERNANCE_USAGE_CATEGORIES_SQL,
    [input.workspaceId, input.from, input.to],
  )
  return summarizeRows(rows)
}

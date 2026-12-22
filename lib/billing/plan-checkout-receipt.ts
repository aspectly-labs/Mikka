import { sql } from 'drizzle-orm'
import { jsonbTextSql } from '@/lib/primitives/jsonb-predicates'

/** Exclude explicit one-time payments; a missing mode still counts as a plan receipt. */
export const PLAN_CHECKOUT_RECEIPT_PREDICATE_SQL =
  `${jsonbTextSql('billing_checkout_requests.params', 'mode')} IS DISTINCT FROM 'payment'`
export const planCheckoutReceiptPredicate = sql.raw(PLAN_CHECKOUT_RECEIPT_PREDICATE_SQL)

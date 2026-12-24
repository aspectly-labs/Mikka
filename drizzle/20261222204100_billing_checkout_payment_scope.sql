-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #3369 Keeps the one-open-subscription guard; no rows are changed.
-- Deploy only after both plan Checkout and offer readers have the payment-mode fence.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE UNIQUE INDEX IF NOT EXISTS billing_checkout_requests_plan_active_idx
  ON billing_checkout_requests ("workspaceId")
  WHERE "closedAt" IS NULL AND (params ->> 'mode') IS DISTINCT FROM 'payment';
DROP INDEX IF EXISTS billing_checkout_requests_active_idx;
COMMIT;

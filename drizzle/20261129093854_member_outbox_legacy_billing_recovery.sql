-- target: DATABASE_URL
-- migrate: reviewed-data #3536 reconcile historical lifecycle acknowledgements without claiming billing convergence

-- A legacy lifecycle ACK did not prove that Stripe converged: its best-effort
-- write could fail after revocation committed, without saving a seat request.
-- Reopen only these unbound historical completions in the existing outbox.
-- The current reader binds the account and reconciles canonical membership;
-- already-confirmed completions from the fixed-account writer stay complete.
UPDATE mikka_governance_member_outbox
  SET "billingDeliveredAt"=NULL
  WHERE "billingAccountWorkspaceId" IS NULL AND "billingDeliveredAt" IS NOT NULL;

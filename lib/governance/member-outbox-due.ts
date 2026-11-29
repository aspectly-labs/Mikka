/** Persisted member work for the existing audit timer and its lost-wake safety net. */
export const MEMBER_OUTBOX_DUE_SQL = `SELECT "createdAt" AS at FROM mikka_governance_member_outbox WHERE "deliveredAt" IS NULL
  UNION ALL SELECT coalesce("billingLastAttemptAt" + interval '30 seconds', "createdAt") AS at
    FROM mikka_governance_member_outbox WHERE "billingDeliveredAt" IS NULL`

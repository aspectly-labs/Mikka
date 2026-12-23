-- target: MIKKA_DATABASE_URL
-- migrate: reviewed-data #4072 Expand the append witness lookup with a nonblocking partial index.
-- migrate: no-transaction
-- Requires the preceding run_reply_witness_v1 migration.
CREATE INDEX CONCURRENTLY IF NOT EXISTS run_chunks_reply_witness_v1_idx
ON public.run_chunks ("runId", seq DESC)
WHERE seq >= 0 AND public.mikka_run_reply_witness_v1(chunk);

-- migrate: reviewed-data #3552 Add nullable source proof and an immutable guard; no historical row rewrite or backfill.
-- target: MIKKA_DATABASE_URL
-- Additive source proof only. The frozen v1 input, fingerprint, snapshot FK,
-- operation ledger, historical rows and accepted receipts remain unchanged.
ALTER TABLE coding_workspace_review_batches
  ADD COLUMN IF NOT EXISTS "sourceEvidence" jsonb
  CHECK ("sourceEvidence" IS NULL OR
    (jsonb_typeof("sourceEvidence")='object' AND octet_length("sourceEvidence"::text)<=16384));

CREATE OR REPLACE FUNCTION mikka_workspace_review_source_evidence_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."sourceEvidence" IS DISTINCT FROM OLD."sourceEvidence" THEN
    RAISE EXCEPTION 'workspace_review_source_evidence_immutable' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS coding_workspace_review_source_evidence_immutable ON coding_workspace_review_batches;
CREATE TRIGGER coding_workspace_review_source_evidence_immutable
  BEFORE UPDATE OF "sourceEvidence" ON coding_workspace_review_batches
  FOR EACH ROW EXECUTE FUNCTION mikka_workspace_review_source_evidence_immutable();

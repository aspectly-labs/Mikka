-- target: MIKKA_DATABASE_URL

ALTER TABLE account_data_exports
  ADD COLUMN IF NOT EXISTS "activeDownloadId" uuid,
  ADD COLUMN IF NOT EXISTS "activeDownloadExpiresAt" timestamptz;

-- target: MIKKA_DATABASE_URL
-- Before a worker is needed, the thread is the only directory subject.
ALTER TABLE threads
  ADD COLUMN pinned_at timestamptz,
  ADD COLUMN hidden_at timestamptz,
  ADD COLUMN restored_at timestamptz;

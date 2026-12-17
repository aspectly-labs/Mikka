-- migrate: reviewed-data #4379 Build the owner-scoped Bot Home key while leaving the former uniqueness constraint in place.
-- target: MIKKA_DATABASE_URL
-- migrate: no-transaction

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS threads_bot_home_owner_unique_idx
  ON threads (bot_id, owner_id) WHERE kind = 'bot_home';

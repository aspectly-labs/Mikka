-- migrate: reviewed-data #4379 Retire the former Bot-only index after the owner-scoped unique index is valid.
-- migrate: contract #4379 Prerequisite #4394 removes the former index inference from the serving and rollback application.
-- target: MIKKA_DATABASE_URL
-- migrate: no-transaction

DROP INDEX CONCURRENTLY IF EXISTS threads_bot_home_unique_idx;

import { fixtureDatabase } from '../fixtures/guard.mjs'
import { localTestAccountsMode } from '../test-accounts/database-target.mjs'

export function assertDevLocal(env) {
  if (env.NODE_ENV === 'production' || !localTestAccountsMode(env))
    throw new Error('dev:local needs MIKKA_LOCAL_TEST_ACCOUNTS=1 and loopback *_e2e databases (E2E_DATABASE_URL set), off any deployment')
}

// Workspace ownership checks and fixture writes must use the same database.
export function devLocalDatabaseEnv(env) {
  assertDevLocal(env)
  fixtureDatabase(env)
  return {
    DATABASE_URL: env.DATABASE_URL || env.E2E_DATABASE_URL,
    MIKKA_DATABASE_URL: env.MIKKA_DATABASE_URL || env.E2E_DATABASE_URL,
  }
}

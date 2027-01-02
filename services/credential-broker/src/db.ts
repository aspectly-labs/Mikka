import { Pool } from 'pg'
import { readBrokerEnv } from './env'

/** Sole database pool adapter for the standalone credential-broker deployment unit. */
export const brokerPool = new Pool({
  connectionString: readBrokerEnv('MIKKA_DATABASE_URL'),
  max: 3,
  connectionTimeoutMillis: 10_000,
})

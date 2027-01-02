import { Client, Pool, type ClientConfig, type PoolConfig } from 'pg'

/** Canonical Postgres Pool factory inside lib/db/** for application-core modules. */
export function createPostgresPool(config?: PoolConfig): Pool {
  return new Pool(config)
}

/** Canonical Postgres Client factory inside lib/db/** for direct session/protocol transport (LISTEN/NOTIFY, CancelRequest). */
export function createPostgresClient(config?: ClientConfig): Client {
  return new Client(config)
}

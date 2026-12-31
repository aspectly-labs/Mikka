import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

const dialect = new PgDialect()

/** Keep a scoped Drizzle statement and its parameters together on the caller's pg transaction. */
export function pgStatement(query: SQL): [text: string, parameters: unknown[]] {
  const { sql, params } = dialect.sqlToQuery(query)
  return [sql, params]
}

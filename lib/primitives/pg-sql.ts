import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg'

const dialect = new PgDialect()

export type PgQueryExecutor = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>

export function compileSql(statement: SQL) {
  return dialect.sqlToQuery(statement)
}

export function querySql<R extends QueryResultRow = Record<string, unknown>>(
  executor: PgQueryExecutor,
  statement: SQL,
): Promise<QueryResult<R>> {
  const { sql: text, params } = dialect.sqlToQuery(statement)
  return executor.query<R>(text, params)
}

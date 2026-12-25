import { sql, type SQLWrapper } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

// Numbering can add mikka.number to a legacy tombstone. Only a restore
// clears both markers, even when the newer key explicitly contains null.
export function taskDeletedAt(content: SQLWrapper) {
  return sql`coalesce(${content} #>> '{attrs,mikka,deletedAt}', ${content} #>> '{attrs,orvilo,deletedAt}')`
}

// Parameter-free expressions for the existing node-postgres readers.
const dialect = new PgDialect()
export const deletedAtSql = {
  unqualified: dialect.sqlToQuery(taskDeletedAt(sql`content`)).sql,
  i: dialect.sqlToQuery(taskDeletedAt(sql`i.content`)).sql,
  task: dialect.sqlToQuery(taskDeletedAt(sql`task.content`)).sql,
}

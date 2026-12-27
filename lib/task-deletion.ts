import { sql, type SQLWrapper } from 'drizzle-orm'

// Numbering can add mikka.number to a legacy tombstone. Only a restore
// clears both markers, even when the newer key explicitly contains null.
export function taskDeletedAt(content: SQLWrapper) {
  return sql`coalesce(${content} #>> '{attrs,mikka,deletedAt}', ${content} #>> '{attrs,orvilo,deletedAt}')`
}

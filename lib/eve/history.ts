import { and, eq, or, sql } from 'drizzle-orm'
import type { SessionHistoryMessage } from 'eve/channels'
import { jsonbFlagIsNotTrue, jsonbPath, jsonbText } from '../primitives/jsonb-predicates'
import type { EveScope } from './scope'

/** Import visible text only. Rich rows and superseded turns stay in the stored transcript. */
export async function priorHistory(scope: EveScope): Promise<SessionHistoryMessage[]> {
  if (scope.surface !== 'web') return []
  const { db } = await import('../db')
  const { coordinatorMessages } = await import('../db/schema')
  const { id, message, userId, botId, position } = coordinatorMessages
  const role = sql<SessionHistoryMessage['role']>`${jsonbText(message, 'role')}`
  const content = jsonbPath(message, 'content')
  const text = sql<string>`coalesce(CASE jsonb_typeof(${content})
    WHEN 'string' THEN ${jsonbText(message, 'content')}
    WHEN 'array' THEN (
      SELECT string_agg(part->>'text', E'\\n' ORDER BY ordinality)
      FROM jsonb_array_elements(${content}) WITH ORDINALITY AS parts(part, ordinality)
      WHERE part->>'type' = 'text' AND jsonb_typeof(part->'text') = 'string'
    )
  END, '')`
  const rows = await db.select({ id, role, text }).from(coordinatorMessages)
    .where(and(eq(userId, scope.ownerId), eq(botId, scope.botId), sql`NOT (${message} ? 'mikkaSuperseded')`,
      or(eq(role, 'assistant'), and(eq(role, 'user'), jsonbFlagIsNotTrue(message, 'mikkaRetried')))))
    .orderBy(position)
  return rows.filter(row => row.text.trim())
}

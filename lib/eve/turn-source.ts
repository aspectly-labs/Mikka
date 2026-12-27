import 'server-only'
import type { EveScope } from './scope'

export async function readEveTurnSource(scope: EveScope, binding: { sessionId: string; turnId: string }) {
  const { pool } = await import('../db')
  const { rows: [source] } = await pool.query<{
    source_event_id: string
    id: string | null
    payload: Record<string, unknown>
  }>(`SELECT t.source_event_id,e.id,e.payload FROM eve_turn_sources t
    LEFT JOIN coordinator_events e ON e.id=t.source_event_id AND e."userId"=$3 AND e."botId"=$4
    WHERE t.session_id=$1 AND t.turn_id=$2`, [binding.sessionId, binding.turnId, scope.ownerId, scope.botId])
  if (source && !source.id) throw new Error('notFound')
  return { source, sourceEventId: source?.source_event_id, planMode: source?.payload.planMode === true }
}

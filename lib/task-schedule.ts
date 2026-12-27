import 'server-only'
import { sql } from 'drizzle-orm'
import { correlatedColumn } from '@/lib/db/correlated-column'
import { issues } from '@/lib/db/schema'
import type { Definition } from '@/lib/schedules/contract'

type ScheduleRow = { title: string; timing: Definition['timing']; nextAt: string | null }

/** Schedule definitions explicitly linked to this task. Never attach every schedule of its Bot. */
export function taskSchedule(userId: string, workspaceId: string) {
  return sql<ScheduleRow | null>`(select jsonb_build_object('title', s.definition->>'title', 'timing', s.definition->'timing', 'nextAt', s.next_at)
    from user_schedules s where s.owner_id=${userId} and s.definition->'task'->>'kind'='issue_snapshot'
      and s.definition->'task'->>'issueId'=${correlatedColumn(issues.id)}::text and s.status in ('active','paused')
      and s.workspace_id=${correlatedColumn(issues.workspaceId)}
      and s.workspace_id=${workspaceId}::uuid
    order by s.next_at asc nulls last, s.id limit 1)`
}

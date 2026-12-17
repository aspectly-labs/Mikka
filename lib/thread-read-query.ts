import { sql } from 'drizzle-orm'
import { agentRuns, conversationReads } from '@/lib/db/schema'

// Match the transcript's precision. A reply and the end of a run are things
// a reader can see. Lease renewals, title changes and the owner's sends are not.
export const threadReadActivity = sql<Date | null>`date_trunc('milliseconds', greatest(${agentRuns.lastReplyAt}, ${agentRuns.finishedAt}))`
export const threadUnread = sql<boolean>`coalesce(${conversationReads.manuallyUnread}, false)
  or coalesce(${threadReadActivity} > coalesce(${conversationReads.runReadAt}, '-infinity'::timestamptz), false)`

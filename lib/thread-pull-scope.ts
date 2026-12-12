import { sql } from 'drizzle-orm'
import { agentRuns, issues, runPublications } from './db/schema'

/** A receipt identifies its publisher. The run and bound task must agree on
 * the tenant, including when a teammate created the task. */
export const publishedThreadPull = sql`FROM ${runPublications} p
  JOIN ${agentRuns} r ON r.id=p."runId" AND r."userId"=p."userId" AND r."issueId"=p."issueId"
  JOIN ${issues} task ON task.id=r."issueId" AND task."workspaceId"=r."workspaceId"
    AND task."ownershipState"='bound' AND p.status='published'`

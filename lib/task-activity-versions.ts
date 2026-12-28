import 'server-only'
import type { JSONContent } from '@tiptap/core'
import { and, desc, eq, lt, or, sql } from 'drizzle-orm'
import type { db } from './db'
import { issueVersions } from './db/schema'

const ISSUE_ACTIVITY_PAGE_SIZE = 100

/** Call under the task's content grant. LAG needs the row before the private
 * predecessor to compute its description change at the page boundary. */
export async function taskActivityVersions(
  reader: Pick<typeof db, 'select'>,
  issueId: string,
  ownerId: string,
  before?: { revision: number; id: string },
) {
  const scope = and(
    eq(issueVersions.issueId, issueId),
    eq(issueVersions.userId, ownerId),
    before === undefined ? undefined : or(
      lt(issueVersions.revision, before.revision),
      and(eq(issueVersions.revision, before.revision), lt(issueVersions.id, before.id)),
    ),
  )
  const candidates = reader.select().from(issueVersions)
    .where(scope)
    .orderBy(desc(issueVersions.revision), desc(issueVersions.id))
    .limit(ISSUE_ACTIVITY_PAGE_SIZE + 2)
    .as('activity_candidates')
  const { id, issueId: candidateIssueId, userId, revision, title, status, priority, actorType, actorId, sourceRunId, createdAt } = candidates
  const rows = await reader.select({
    id, issueId: candidateIssueId, userId, revision, title, status, priority, actorType, actorId, sourceRunId, createdAt,
    // Only the document's attrs leave the database; body text is used solely for this boolean.
    content: sql<JSONContent>`jsonb_build_object('type', 'doc', 'attrs', ${candidates.content}->'attrs')`.as('content'),
    descriptionChanged: sql<boolean>`(${candidates.content}->'content') IS DISTINCT FROM LAG(${candidates.content}->'content') OVER (ORDER BY ${candidates.revision}, ${candidates.id})`.as('descriptionChanged'),
  }).from(candidates)
    .orderBy(desc(candidates.revision), desc(candidates.id))
  const predecessor = rows[ISSUE_ACTIVITY_PAGE_SIZE] ?? null
  return { rows: rows.slice(0, ISSUE_ACTIVITY_PAGE_SIZE), hasMore: predecessor !== null, predecessor }
}

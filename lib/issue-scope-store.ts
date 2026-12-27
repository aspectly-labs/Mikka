import 'server-only'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { issueListScopesBeforeChange, issueListScopeChanged } from '@/lib/live/lists'
import { issues, issueVersions, linearIssueLinks } from '@/lib/db/schema'
import { activityActor } from '@/lib/activity-actor'
import { issueView } from '@/lib/task-identifier-server'
import { reviewTaskChanged } from './coding-workspace/review-sessions'
import { withTaskWorkspace } from '@/lib/task-workspace'

type Change = { id: string; revision: number }

/** Disable synchronization on the owner's current task revision. The workspace stays fixed. */
export async function disableIssueSync(user: { id: string }, workspaceId: string, input: Change) {
  for (let attempt = 0; ; attempt++) {
    try { return await withTaskWorkspace(user, workspaceId, () => disableInTransaction(user.id, workspaceId, input)) }
    catch (error) {
      const cause = error instanceof Error && error.cause ? error.cause : error
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : null
      // Run writes can already hold a run row when its scope fence is reached.
      // Only a rolled-back local transaction is retried; no provider IO occurs.
      if (attempt >= 2 || (code !== '40P01' && code !== '40001')) throw error
    }
  }
}

async function disableInTransaction(userId: string, workspaceId: string, input: Change) {
  return db.transaction(async tx => {
    // Imports reserve the remote UUID before looking up or creating an issue.
    // Take that lock before the local row lock to avoid import/detach deadlocks.
    const [link] = await tx.select({ remoteId: linearIssueLinks.linearIssueId }).from(linearIssueLinks).where(eq(linearIssueLinks.issueId, input.id)).limit(1)
    if (link) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${link.remoteId}, 0))`)
    const [latest] = await tx.select().from(issues).where(and(eq(issues.id, input.id), eq(issues.workspaceId, workspaceId))).for('update')
    if (!latest || latest.userId !== userId) return { error: 'issueScopeOwnerOnly' as const }
    if (latest.revision !== input.revision) return { error: 'issueStale' as const }
    const previousLists = await issueListScopesBeforeChange(latest)
    const [saved] = await tx.update(issues).set({ linearSyncPolicy: 'disabled', linearSyncBlocked: true, scopeSetBy: 'user', scopeConfidence: null, revision: latest.revision + 1, updatedAt: new Date() })
      .where(and(eq(issues.id, latest.id), eq(issues.userId, userId), eq(issues.revision, input.revision))).returning()
    reviewTaskChanged(tx, latest, saved)
    await tx.insert(issueVersions).values({ id: crypto.randomUUID(), issueId: saved.id, userId: saved.userId, revision: saved.revision, title: saved.title, content: saved.content, status: saved.status, priority: saved.priority, ...activityActor(userId) })
    await issueListScopeChanged(tx, saved.id, previousLists)
    return { issue: await issueView(saved, tx) }
  })
}

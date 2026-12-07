import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { bots, coordinatorSessions, issues, suggestions, userFacts, userFactDecisions, userFactUndo, userFactUses } from '@/lib/db/schema'
import { memoryEnabled } from './store'
import { projectDb, projects } from '@/lib/db/projects'
import { teamProjects } from '@/lib/db/team-schema'
import { workspaces } from '@/lib/db/workspace-schema'
import { workspaceDb } from '@/lib/workspace-db'
import { activeTaskWorkspaces, requireTaskWorkspace, taskReaderScope, withTaskWorkspace } from '@/lib/task-workspace'
import { WorkspaceError } from '@/lib/workspace-error'
import { issueForUser } from '@/lib/issue-access'
import { issueVisibilityPredicate } from '@/lib/issue-visibility-policy'
import { assertContextScopeBoundary } from '@/lib/instructions/context-scope'
import { clampSubject, subjectKey } from './facts'
import type { UserFactKind } from './kinds'
import { memoryTargetUrl, notificationMemorySource, suggestionSourceId, type MemorySource } from './provenance'
import { factScopeApplies, projectApprovedPromptFacts } from './prompt-projection'
export type { MemorySource } from './provenance'

/** These facts belong to a person. Scoping controls where that person's facts may be read, never sharing them with teammates. */
export type MemoryScope =
  | { kind: 'global'; ids: [] }
  | { kind: 'workspaces' | 'projects'; ids: string[] }
export type MemoryAction = 'correct' | 'remove' | 'setScope' | 'approve' | 'reject' | 'undo'
export type MemoryUse = { kind: 'thread' | 'task'; id: string; url: string | null; usedAt: string }
export type MemoryItem = {
  id: string; kind: UserFactKind; subject: string; userEdited: boolean
  /** Where the fact is true of; null is a fact about the person themselves (ALE-68). */
  repository: string | null
  createdAt: string; firstSeenAt: string
  reviewStatus: 'approved' | 'pending'; source: MemorySource | null
  usedCount: number; recentUses: MemoryUse[]
  scope: MemoryScope; actions: MemoryAction[]; undoUntil: string | null
}
export const MEMORY_UNDO_MS = 2 * 60_000
// Keep non-enumerable session/token provenance through the canonical gate.
// Membership and projects live in DATABASE_URL; facts and uses in MIKKA_DATABASE_URL.
export type MemoryReader = Parameters<typeof withTaskWorkspace>[0]

const memberWorkspace = (reader: MemoryReader, workspaceId: string) => requireTaskWorkspace(reader, workspaceId)

/** A legacy personal project has no team link; a team project must be linked to this exact workspace. */
async function projectsInWorkspace(userId: string, workspaceId: string, kind: 'personal' | 'team') {
  if (kind === 'team') {
    return projectDb.selectDistinct({ id: projects.id, name: projects.name }).from(teamProjects)
      .innerJoin(projects, eq(projects.id, teamProjects.projectId))
      .where(eq(teamProjects.workspaceId, workspaceId))
  }
  return projectDb.select({ id: projects.id, name: projects.name }).from(projects)
    .leftJoin(teamProjects, eq(teamProjects.projectId, projects.id))
    .where(and(eq(projects.userId, userId), isNull(teamProjects.projectId)))
}

/** Caller already has an authenticated person; membership and project links are rechecked for every read. */
export async function readMemoryView(reader: MemoryReader, workspaceId: string, choices?: { id: string; name: string }[]) {
  const { userId } = taskReaderScope(reader)
  return withTaskWorkspace(reader, workspaceId, async workspace => {
    const [projectOptions, all, undo] = await Promise.all([
      projectsInWorkspace(userId, workspaceId, workspace.kind),
      db.select().from(userFacts).where(eq(userFacts.userId, userId)).orderBy(desc(userFacts.updatedAt)),
      db.select().from(userFactUndo).where(and(eq(userFactUndo.userId, userId), sql`${userFactUndo.expiresAt} > now()`)),
    ])
    const projectIds = new Set(projectOptions.map(item => item.id))
    const visible = all.filter(row => factScopeApplies(row, workspaceId, projectIds))
    const undoById = new Map(undo.map(row => [row.factId, row]))
    const ids = visible.filter(row => row.state === 'active').map(row => row.id)
    // A global fact does not grant access to another workspace's usage targets.
    // Counts and recent targets describe only this currently authorized scope.
    const taskVisibility = issueVisibilityPredicate(userId, { allowedIds: [], workspaceIds: [workspaceId] })
    const uses = ids.length ? await db.execute(sql`
      with ranked as (
        select "factId", "targetKind", "targetId", "targetUrl", "usedAt",
          count(*) over (partition by "factId")::integer as "usedCount",
          row_number() over (partition by "factId" order by "usedAt" desc, "eventId" desc) as rn
        from user_fact_uses where "userId" = ${userId} and ${inArray(userFactUses.factId, ids)}
          and (
            ("targetKind" = 'thread' and exists (select 1 from ${bots}
              where ${bots.id} = user_fact_uses."targetId" and ${bots.ownerId} = ${userId} and ${bots.workspaceId} = ${workspaceId}))
            or ("targetKind" = 'task' and exists (select 1 from ${issues}
              where ${issues.id} = user_fact_uses."targetId" and ${taskVisibility}))
          )
      )
      select "factId", "targetKind", "targetId", "targetUrl", "usedAt", "usedCount"
      from ranked where rn <= 5
    `) : { rows: [] }
    const useById = new Map<string, { count: number; recent: MemoryUse[] }>()
    for (const untyped of uses.rows) {
      const row = untyped as { factId: string; targetKind: 'thread' | 'task'; targetId: string; targetUrl: string | null; usedAt: Date; usedCount: number }
      const item = useById.get(row.factId) ?? { count: Number(row.usedCount), recent: [] }
      item.recent.push({ kind: row.targetKind, id: row.targetId, url: memoryTargetUrl(row.targetKind, row.targetId), usedAt: new Date(row.usedAt).toISOString() })
      useById.set(row.factId, item)
    }
    const sourceIds = [...new Set(visible.filter(row => row.sourceKind === 'thread' && z.uuid().safeParse(row.sourceId).success)
      .map(row => row.sourceId!.toLowerCase()))]
    const sourceThreads = new Set(sourceIds.length ? (await db.select({ id: bots.id }).from(bots).where(and(
      inArray(bots.id, sourceIds), eq(bots.ownerId, userId), eq(bots.workspaceId, workspaceId),
    ))).map(row => row.id) : [])
    const noticeIds = [...new Set(visible.map(row => suggestionSourceId(row.sourceId)).filter((id): id is string => id !== null))]
    const notices = new Map((noticeIds.length ? await db.select({ id: suggestions.id, source: suggestions.source, externalId: suggestions.externalId,
      matterKey: suggestions.matterKey, url: suggestions.url }).from(suggestions).innerJoin(bots, eq(bots.id, suggestions.botId)).where(and(
      inArray(suggestions.id, noticeIds), eq(suggestions.userId, userId), eq(bots.ownerId, userId), eq(bots.workspaceId, workspaceId),
    )) : []).map(row => [row.id, row]))
    const decisionIds = visible.filter(row => row.sourceKind === 'decision' && z.uuid().safeParse(row.sourceId).success).map(row => row.sourceId!)
    const decisions = new Map((decisionIds.length ? await db.select().from(userFactDecisions).where(and(
      inArray(userFactDecisions.id, decisionIds), eq(userFactDecisions.userId, userId),
    )) : []).map(row => [row.id, row]))
    const readableFacts = new Set(ids)
    const source = (row: typeof all[number]): MemorySource | null => {
      if (!row.sourceKind) return null
      const unknown: MemorySource = { kind: row.sourceKind, id: null, url: null }
      const notice = notices.get(suggestionSourceId(row.sourceId) ?? '')
      if (notice) return notificationMemorySource(row, notice) ?? unknown
      if (row.sourceKind === 'told' && row.clientRequestId && row.sourceId === row.id) return { kind: 'told', id: row.id, url: null }
      if (row.sourceKind === 'thread' && sourceThreads.has(row.sourceId?.toLowerCase() ?? '')) {
        const id = row.sourceId!.toLowerCase()
        return { kind: 'thread', id, url: memoryTargetUrl('thread', id) }
      }
      const decision = row.sourceKind === 'decision' ? decisions.get(row.sourceId ?? '') : null
      if (decision && decision.factId === row.id && decision.sourceFactIds.length >= 1
        && decision.sourceFactIds.every(id => id !== row.id && readableFacts.has(id))) return { kind: 'decision', id: decision.id, url: null }
      return unknown
    }
    const view = (row: typeof all[number]): MemoryItem => {
      const tombstone = undoById.get(row.id)
      const undone = row.state === 'deleted' && !!tombstone
      const uses = useById.get(row.id)
      const actions: MemoryAction[] = undone ? ['undo'] : row.reviewStatus === 'pending'
        ? ['approve', 'reject', 'correct', 'remove', 'setScope']
        : ['correct', 'remove', 'setScope']
      return {
        id: row.id, kind: row.kind, subject: row.subject, userEdited: row.userEdited, repository: row.repository,
        createdAt: row.createdAt.toISOString(), firstSeenAt: row.firstSeenAt.toISOString(),
        reviewStatus: row.reviewStatus,
        source: source(row),
        usedCount: uses?.count ?? 0, recentUses: uses?.recent ?? [],
        scope: { kind: row.scopeKind, ids: row.scopeIds } as MemoryScope,
        actions, undoUntil: undone ? tombstone.expiresAt.toISOString() : null,
      }
    }
    const live = visible.filter(row => row.state === 'active')
    const allowedIds = (await activeTaskWorkspaces(reader)).map(item => item.id)
    const membershipOptions = choices ? choices.filter(item => allowedIds.includes(item.id))
      : allowedIds.length ? await workspaceDb.select({ id: workspaces.id, name: workspaces.name }).from(workspaces)
        .where(inArray(workspaces.id, allowedIds)) : []
    return {
      total: live.filter(row => row.reviewStatus === 'approved').length,
      facts: live.filter(row => row.reviewStatus === 'approved').slice(0, 500).map(view),
      pending: live.filter(row => row.reviewStatus === 'pending').slice(0, 500).map(view),
      undoable: visible.filter(row => row.state === 'deleted' && undoById.has(row.id)).slice(0, 50).map(view),
      scopeOptions: { workspaces: membershipOptions, projects: projectOptions },
    }
  })
}

/** Exact target validation; never accept a client-selected project or workspace just because it is a UUID. */
async function validatedScope(reader: MemoryReader, input: MemoryScope): Promise<MemoryScope> {
  const { userId } = taskReaderScope(reader)
  if (input.kind === 'global') return { kind: 'global', ids: [] }
  const ids = [...new Set(input.ids)].sort()
  if (!ids.length || ids.length > 50) throw new WorkspaceError('workspaceAccessDenied')
  const memberWorkspaces = await activeTaskWorkspaces(reader)
  if (input.kind === 'workspaces') {
    if (ids.some(id => !memberWorkspaces.some(workspace => workspace.id === id))) throw new WorkspaceError('workspaceAccessDenied')
  } else {
    const workspaceIds = memberWorkspaces.map(row => row.id)
    const [team, personal] = await Promise.all([
      workspaceIds.length ? projectDb.selectDistinct({ id: teamProjects.projectId }).from(teamProjects)
        .where(and(inArray(teamProjects.workspaceId, workspaceIds), inArray(teamProjects.projectId, ids))) : Promise.resolve([]),
      memberWorkspaces.some(workspace => workspace.kind === 'personal')
        ? projectDb.select({ id: projects.id }).from(projects).leftJoin(teamProjects, eq(teamProjects.projectId, projects.id))
          .where(and(eq(projects.userId, userId), isNull(teamProjects.projectId), inArray(projects.id, ids))) : Promise.resolve([]),
    ])
    if (new Set([...team, ...personal].map(row => row.id)).size !== ids.length) throw new WorkspaceError('workspaceAccessDenied')
  }
  return { kind: input.kind, ids }
}

async function accessibleFact(reader: MemoryReader, workspaceId: string, id: string) {
  const { userId } = taskReaderScope(reader)
  const ws = await memberWorkspace(reader, workspaceId)
  const [fact] = await db.select().from(userFacts).where(and(eq(userFacts.id, id), eq(userFacts.userId, userId))).limit(1)
  const projectIds = new Set((await projectsInWorkspace(userId, workspaceId, ws.kind)).map(project => project.id))
  return fact && factScopeApplies(fact, workspaceId, projectIds) ? fact : null
}

/** User-authored facts are approved immediately. requestId is a persistent idempotency key. */
export async function addMemoryFact(reader: MemoryReader, workspaceId: string, input: { requestId: string; kind: UserFactKind; subject: string; scope: MemoryScope }) {
  const { userId } = taskReaderScope(reader)
  assertContextScopeBoundary({ store: 'memory', category: 'user_fact', actorId: userId, ownerId: userId })
  return withTaskWorkspace(reader, workspaceId, async () => {
    const scope = await validatedScope(reader, input.scope)
    const subject = clampSubject(input.subject)
    const key = subjectKey(subject)
    if (!key) return null
    return db.transaction(async tx => {
      const [replayed] = await tx.select({ id: userFacts.id }).from(userFacts)
        .where(and(eq(userFacts.userId, userId), eq(userFacts.clientRequestId, input.requestId))).limit(1)
      if (replayed) return replayed.id
      const at = new Date()
      const id = randomUUID()
      const [inserted] = await tx.insert(userFacts).values({
        id, userId, kind: input.kind, subject, subjectKey: key,
        value: {}, evidence: [], confidence: 1, firstSeenAt: at, lastSeenAt: at,
        userEdited: true, reviewStatus: 'approved', sourceKind: 'told', sourceId: id,
        scopeKind: scope.kind, scopeIds: scope.ids, clientRequestId: input.requestId,
      }).onConflictDoNothing().returning({ id: userFacts.id })
      if (inserted) return inserted.id
      const [again] = await tx.select({ id: userFacts.id }).from(userFacts)
        .where(and(eq(userFacts.userId, userId), eq(userFacts.clientRequestId, input.requestId))).limit(1)
      if (again) return again.id
      // A different request with the same (kind,subject) must not overwrite another scope.
      return null
    })
  })
}

/** Two-minute undo: delete clears actual fact payload immediately; snapshot is only ever read by this owner. */
export async function removeMemoryFact(reader: MemoryReader, workspaceId: string, id: string, pendingOnly = false) {
  const { userId } = taskReaderScope(reader)
  return withTaskWorkspace(reader, workspaceId, async () => {
    const visible = await accessibleFact(reader, workspaceId, id)
    if (!visible) return false
    return db.transaction(async tx => {
      const [row] = await tx.select().from(userFacts).where(and(eq(userFacts.id, id), eq(userFacts.userId, userId))).for('update').limit(1)
      if (!row) return false
      if (row.state === 'deleted') return true
      if (row.state !== 'active' || pendingOnly && row.reviewStatus !== 'pending') return false
      const expiresAt = new Date(Date.now() + MEMORY_UNDO_MS)
      await tx.insert(userFactUndo).values({
        factId: id, userId, expiresAt,
        snapshot: { value: row.value, evidence: row.evidence, reviewStatus: row.reviewStatus, sourceKind: row.sourceKind,
          sourceId: row.sourceId, sourceUrl: row.sourceUrl },
      }).onConflictDoUpdate({ target: userFactUndo.factId, set: { snapshot: {
        value: row.value, evidence: row.evidence, reviewStatus: row.reviewStatus,
        sourceKind: row.sourceKind, sourceId: row.sourceId, sourceUrl: row.sourceUrl,
      }, expiresAt } })
      await tx.update(userFacts).set({ state: 'deleted', value: {}, evidence: [], sourceKind: null, sourceId: null, sourceUrl: null, updatedAt: new Date() })
        .where(and(eq(userFacts.id, id), eq(userFacts.userId, userId)))
      return true
    })
  })
}

export async function undoMemoryFact(reader: MemoryReader, workspaceId: string, id: string) {
  const { userId } = taskReaderScope(reader)
  return withTaskWorkspace(reader, workspaceId, async () => {
    const visible = await accessibleFact(reader, workspaceId, id)
    if (!visible) return false
    return db.transaction(async tx => {
      const [fact] = await tx.select({ state: userFacts.state }).from(userFacts)
        .where(and(eq(userFacts.id, id), eq(userFacts.userId, userId))).for('update').limit(1)
      if (!fact) return false
      if (fact.state === 'active') return true // repeated undo
      if (fact.state !== 'deleted') return false
      const [undo] = await tx.select().from(userFactUndo).where(and(
        eq(userFactUndo.factId, id), eq(userFactUndo.userId, userId),
        sql`${userFactUndo.expiresAt} > now()`,
      )).limit(1)
      if (!undo) return false
      await tx.update(userFacts).set({
        state: 'active', value: undo.snapshot.value, evidence: undo.snapshot.evidence,
        reviewStatus: undo.snapshot.reviewStatus, sourceKind: undo.snapshot.sourceKind,
        sourceId: undo.snapshot.sourceId, sourceUrl: undo.snapshot.sourceUrl, updatedAt: new Date(),
      }).where(and(eq(userFacts.id, id), eq(userFacts.userId, userId)))
      await tx.delete(userFactUndo).where(eq(userFactUndo.factId, id))
      return true
    })
  })
}

export async function reviewMemoryFact(reader: MemoryReader, workspaceId: string, id: string, decision: 'approve' | 'reject') {
  if (decision === 'reject') return removeMemoryFact(reader, workspaceId, id, true)
  const { userId } = taskReaderScope(reader)
  return withTaskWorkspace(reader, workspaceId, async () => {
    const visible = await accessibleFact(reader, workspaceId, id)
    if (!visible || visible.state !== 'active') return false
    await db.update(userFacts).set({ reviewStatus: 'approved', userEdited: true, updatedAt: new Date() })
      .where(and(eq(userFacts.id, id), eq(userFacts.userId, userId), eq(userFacts.state, 'active'), ne(userFacts.reviewStatus, 'approved')))
    return true
  })
}

export async function setMemoryFactScope(reader: MemoryReader, workspaceId: string, id: string, input: MemoryScope) {
  const { userId } = taskReaderScope(reader)
  return withTaskWorkspace(reader, workspaceId, async () => {
    const scope = await validatedScope(reader, input)
    const [owned] = await db.select().from(userFacts).where(and(eq(userFacts.id, id), eq(userFacts.userId, userId))).limit(1)
    if (!owned || owned.state !== 'active') return false
    if (!await accessibleFact(reader, workspaceId, id)) return false
    if (owned.scopeKind === scope.kind && JSON.stringify([...owned.scopeIds].sort()) === JSON.stringify(scope.ids)) return true
    await db.update(userFacts).set({ scopeKind: scope.kind, scopeIds: scope.ids, updatedAt: new Date() })
      .where(and(eq(userFacts.id, id), eq(userFacts.userId, userId), eq(userFacts.state, 'active')))
    return true
  })
}

export async function mayCorrectMemoryFact(reader: MemoryReader, workspaceId: string, id: string, newSubject: string) {
  const { userId } = taskReaderScope(reader)
  const current = await accessibleFact(reader, workspaceId, id)
  if (!current || current.state !== 'active') return false
  const key = subjectKey(clampSubject(newSubject))
  if (!key) return false
  const [other] = await db.select({ id: userFacts.id }).from(userFacts)
    .where(and(eq(userFacts.userId, userId), eq(userFacts.kind, current.kind), eq(userFacts.subjectKey, key), ne(userFacts.id, id))).limit(1)
  // Avoid correction merging a hidden workspace-specific fact into the selected workspace.
  if (other && !await accessibleFact(reader, workspaceId, other.id)) return false
  return true
}

/**
 * Internal only. The event is attributable to an existing owner-visible bot chat or task.
 * Repeated event IDs do not inflate the use count; deleted, pending or out-of-scope facts cannot be recorded.
 */
export async function recordMemoryFactUsage(reader: MemoryReader, workspaceId: string,
  event: { eventId: string; kind: 'thread' | 'task'; targetId: string; url?: string | null },
  factIds: readonly string[]) {
  if (!factIds.length) return 0
  const { userId } = taskReaderScope(reader)
  return withTaskWorkspace(reader, workspaceId, async workspace => {
    if (event.kind === 'thread') {
      const [session] = await db.select({ id: coordinatorSessions.botId }).from(coordinatorSessions)
        .innerJoin(bots, eq(coordinatorSessions.botId, bots.id))
        .where(and(eq(coordinatorSessions.userId, userId), eq(bots.ownerId, userId),
          eq(bots.workspaceId, workspaceId), eq(coordinatorSessions.botId, event.targetId))).limit(1)
      if (!session) return 0
    } else if ((await issueForUser(reader, event.targetId))?.workspaceId !== workspaceId) return 0
    // A project-bound fact may be used only for a task actually attached to that project.
    // A general bot chat is not a project and cannot borrow its restricted facts.
    const targetProjects = event.kind === 'task'
      ? new Set((await projectDb.select({ id: projects.id }).from(projects)
        .where(sql`${projects.issueIds} @> ${JSON.stringify([event.targetId])}::jsonb`)).map(p => p.id))
      : new Set<string>()
    const allowedProjects = new Set((await projectsInWorkspace(userId, workspaceId, workspace.kind))
      .map(p => p.id).filter(id => targetProjects.has(id)))
    const rows = await db.select().from(userFacts).where(and(
      eq(userFacts.userId, userId), eq(userFacts.state, 'active'), eq(userFacts.reviewStatus, 'approved'),
      inArray(userFacts.id, [...new Set(factIds)]),
    ))
    const eligible = rows.filter(row => factScopeApplies(row, workspaceId, allowedProjects))
    if (!eligible.length) return 0
    const url = memoryTargetUrl(event.kind, event.targetId)
    const stored = await db.insert(userFactUses).values(eligible.map(fact => ({
      factId: fact.id, userId, eventId: event.eventId, targetKind: event.kind, targetId: event.targetId, targetUrl: url,
    }))).onConflictDoNothing().returning({ factId: userFactUses.factId })
    return stored.length
  })
}

/** Existing hourly user-facts cron, never a new timer or polling path. */
export async function purgeExpiredMemoryUndo() {
  const removed = await db.delete(userFactUndo).where(sql`${userFactUndo.expiresAt} <= now()`).returning({ factId: userFactUndo.factId })
  if (removed.length) await db.delete(userFactDecisions).where(and(inArray(userFactDecisions.factId, removed.map(row => row.factId)),
    sql`exists (select 1 from ${userFacts} where ${userFacts.id} = ${userFactDecisions.factId} and ${userFacts.state} = 'deleted')`))
  return removed.length
}

async function readScopedApprovedPromptFacts(userId: string, workspaceId: string, botId: string | null) {
  const { usedRepositoriesForBot } = await import('@/lib/coordinator/github-context')
  const [facts, repositories] = await Promise.all([
    db.select({ id: userFacts.id, subject: userFacts.subject, repository: userFacts.repository, scopeKind: userFacts.scopeKind, scopeIds: userFacts.scopeIds })
      .from(userFacts).where(and(eq(userFacts.userId, userId), eq(userFacts.state, 'active'), eq(userFacts.reviewStatus, 'approved')))
      .orderBy(desc(userFacts.lastSeenAt)).limit(500),
    botId ? usedRepositoriesForBot(userId, botId) : Promise.resolve<readonly string[]>([]),
  ])
  return projectApprovedPromptFacts(facts, workspaceId, repositories)
}

/**
 * Strictly read-only approved fact projection for instruction context previews.
 * Reuses the exact workspace + repository + character-budget projection of
 * `memoryForBotPrompt` without recording `user_fact_uses` receipts.
 * Fail-closed: when `ownedBotId` is null or does not belong to `(userId, workspaceId)`,
 * repository-scoped facts are excluded.
 */
export async function previewApprovedPromptFacts(
  reader: MemoryReader,
  workspaceId: string,
  ownedBotId: string | null,
): Promise<string> {
  const { userId } = taskReaderScope(reader)
  assertContextScopeBoundary({ store: 'memory', category: 'user_fact', actorId: userId, ownerId: userId })
  return withTaskWorkspace(reader, workspaceId, async () => {
    let scopedBotId: string | null = null
    if (ownedBotId) {
      const [bot] = await db.select({ id: bots.id }).from(bots)
        .where(and(eq(bots.id, ownedBotId), eq(bots.ownerId, userId), eq(bots.workspaceId, workspaceId)))
        .limit(1)
      scopedBotId = bot?.id ?? null
    }
    const { section } = await readScopedApprovedPromptFacts(userId, workspaceId, scopedBotId)
    return section
  })
}

/**
 * Only approved, in-scope facts are put in an actual Coordinator/Bot turn.
 * A project-only fact never leaks into an unbound chat. The signed host supplies
 * the owned native turn; its retries share one usage receipt. Legacy callers
 * retain their original lease identity, which never authorizes a native turn.
 */
export async function memoryForBotPrompt(reader: MemoryReader, botId: string, enabled?: boolean, nativeTurn?: { sessionId: string; turnId: string }): Promise<string> {
  const { userId } = taskReaderScope(reader)
  assertContextScopeBoundary({ store: 'memory', category: 'user_fact', actorId: userId, ownerId: userId })
  // Hosted preparation already read this owner's switch with the conversation.
  // Reuse that snapshot rather than issuing a second preference query in a turn.
  if (!(enabled ?? await memoryEnabled(userId))) return ''
  const [bot] = await db.select({ workspaceId: bots.workspaceId }).from(bots)
    .where(and(eq(bots.id, botId), eq(bots.ownerId, userId))).limit(1)
  if (!bot) return ''
  return withTaskWorkspace(reader, bot.workspaceId, async () => {
    if (nativeTurn) {
      const owned = await db.execute(sql`SELECT 1 FROM eve_sessions s
        JOIN eve_turn_sources t ON t.session_id=s.session_id
        JOIN coordinator_events e ON e.id=t.source_event_id
        WHERE s.session_id=${nativeTurn.sessionId} AND t.turn_id=${nativeTurn.turnId}
          AND s.owner_id=${userId} AND s.bot_id=${botId}::uuid AND s.workspace_id=${bot.workspaceId}::uuid
          AND s.surface='web' AND e."userId"=${userId} AND e."botId"=${botId}::uuid`)
      if (!owned.rows.length) {
        const { eveGoalTurnAuthority } = await import('../eve/goal-store')
        const authority = await eveGoalTurnAuthority(db, { ownerId: userId, botId, workspaceId: bot.workspaceId, surface: 'web' }, nativeTurn)
        if (authority !== 'active') throw new WorkspaceError('workspaceAccessDenied')
      }
    }
    const { section, shown } = await readScopedApprovedPromptFacts(userId, bot.workspaceId, botId)
    if (!shown.length) return ''
    // Compatibility status can contain a native session id across many turns.
    // Only the persisted native tuple identifies a use in that path.
    const [legacy] = nativeTurn ? [] : await db.select({ leaseHolder: coordinatorSessions.leaseHolder }).from(coordinatorSessions)
      .where(and(eq(coordinatorSessions.userId, userId), eq(coordinatorSessions.botId, botId))).limit(1)
    const identity = nativeTurn ? ['eve', nativeTurn.sessionId, nativeTurn.turnId] : legacy?.leaseHolder
    if (identity) {
      const hash = createHash('sha256').update(JSON.stringify([userId, botId, identity])).digest()
      hash[6] = (hash[6] & 15) | 64
      hash[8] = (hash[8] & 63) | 128
      const hex = hash.subarray(0, 16).toString('hex')
      const eventId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
      await recordMemoryFactUsage(reader, bot.workspaceId, { eventId, kind: 'thread', targetId: botId }, shown.map(f => f.id))
    }
    return section
  })
}

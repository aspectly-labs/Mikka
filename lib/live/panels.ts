import { afterLiveCommit, publishLiveTargets, sendLiveTargets } from './publish'
import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, bots, issues, threads } from '../db/schema'
import { runtimeEnv } from '@/lib/env/server'
import { databaseCommitScope } from '../db/commit-effects'
import type { LiveInvalidation } from '@mikka/protocol/live'
import { jsonbSafeUuid } from '../primitives/jsonb-predicates'
import { liveGatewayConfig, type LiveScope } from './scope'
import { batchStreamInvalidation } from './stream-batch'
import { wakeTokens, wakeWorkflowAfterCommit } from '../workflow-wake'
import { armDueTimerAfterCommit } from '../due-timer'
import { publishThreadStreamWithPool } from '../interop/thread-stream'

const dialect = new PgDialect()
type Database = Pick<PoolClient, 'query'>
type Source = { id: string; userId: string; workspaceId: string }
export type ThreadLiveReference = { id: string; workspaceId: string | null }

/** Resolve persisted entity scopes in the workspace DB. Its active membership
 * check is the ticket's check; never infer a scope from the page's selection. */
async function sourceScopes(workspaceDatabase: Database, sources: Source[]): Promise<Map<string, LiveScope>> {
  if (!sources.length) return new Map()
  const { rows } = await workspaceDatabase.query<{ id: string; ownerId: string; workspaceId: string }>(
    `SELECT s.id,s."userId" AS "ownerId",w.id AS "workspaceId"
     FROM jsonb_to_recordset($1::jsonb) AS s(id uuid,"userId" text,"workspaceId" uuid)
     JOIN mikka_workspaces w ON w.id=s."workspaceId"
     JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m."userId"=s."userId" AND m.status='active'
     WHERE w.kind='team' OR w."userId"=s."userId"`,
    [JSON.stringify(sources)],
  )
  return new Map(rows.map(row => [row.id, { ownerId: row.ownerId, workspaceId: row.workspaceId }]))
}

export async function threadLiveReferences(database: Database, workspaceDatabase: Database, runIds: string[], ownerId: string): Promise<ThreadLiveReference[]> {
  if (!runIds.length) return []
  const stmt = dialect.sqlToQuery(sql`SELECT r.id,r."userId",r."issueId",b.id AS "botId",i.scope,r."workspaceId" FROM ${agentRuns} r
     LEFT JOIN ${issues} i ON i.id=r."issueId"
     LEFT JOIN ${bots} b ON b.id=coalesce(
       (SELECT owned.id FROM computer_run_bindings crb JOIN ${bots} owned ON owned.id=crb."botId" AND owned."ownerId"=crb."ownerId"
         WHERE crb."runId"=r.id AND crb."ownerId"=r."userId"),
       (SELECT owned.id FROM ${bots} owned WHERE owned.id=r."botId" AND owned."ownerId"=r."userId"),
       (SELECT owned.id FROM bot_cloud_runtimes runtime JOIN ${bots} owned ON owned.id=runtime."botId" AND owned."ownerId"=runtime."ownerId"
         WHERE runtime."agentId"=r."agentId" AND runtime."ownerId"=r."userId" LIMIT 1))
     WHERE r.id=ANY(${sql.param(runIds)}::uuid[]) AND r."userId"=${ownerId}
       AND (r."issueId" IS NULL OR i."ownershipState"='bound')
       AND r."workspaceId" IS NOT NULL
       AND (r."issueId" IS NULL OR i."workspaceId"=r."workspaceId")
       AND (b."workspaceId" IS NULL OR r."workspaceId"=b."workspaceId")
       AND (r."botId" IS NULL OR b.id IS NOT NULL)`)
  const { rows } = await database.query<Source>(stmt.sql, stmt.params)
  const scopes = await sourceScopes(workspaceDatabase, rows)
  return runIds.map(id => ({ id, workspaceId: scopes.get(id)?.workspaceId ?? null }))
}

/** Resolve issue ownership in the application DB and its active audience in the workspace DB. */
export async function issueAudienceTargets(database: Database, workspaceDatabase: Database, issueIds: readonly string[],
  kind: 'issue_document' | 'issue_relations' | 'issue_threads' | 'issue_members' | 'pull_request_status', viewerId: string | null = null,
  previous?: { workspaceId: string; readers: Set<string>; events: LiveInvalidation[] }) {
  const issueStmt = dialect.sqlToQuery(sql`SELECT id,"workspaceId" FROM ${issues} WHERE id=ANY(${sql.param(issueIds)}::uuid[]) AND "ownershipState"='bound' AND "workspaceId" IS NOT NULL
       AND coalesce(content->'attrs'->'mikka',content->'attrs'->'orvilo')->>'deletedAt' IS NULL`)
  const { rows } = issueIds.length ? await database.query<{ id: string; workspaceId: string }>(issueStmt.sql, issueStmt.params) : { rows: [] }
  const byId = new Map(rows.map(row => [row.id, row.workspaceId]))
  const byWorkspace = Map.groupBy(issueIds.filter(id => byId.has(id.toLowerCase())), id => byId.get(id.toLowerCase())!)
  // A deleted task has no visible row. Its previous readers still need the same membership check.
  if (previous?.readers.size && !byWorkspace.has(previous.workspaceId)) byWorkspace.set(previous.workspaceId, [])
  const scopes = await documentScopes(workspaceDatabase, [...byWorkspace.keys()], viewerId)
  return scopes.flatMap(scope => {
    const events: LiveInvalidation[] = byWorkspace.get(scope.workspaceId)!.map(id => ({ kind, id }))
    if (scope.workspaceId === previous?.workspaceId && previous.readers.has(scope.ownerId)) {
      events.push(...previous.events.filter(event => !events.some(current => current.kind === event.kind && current.id === event.id)))
    }
    return events.length ? [{ scope, events }] : []
  })
}

async function documentScopes(workspaceDatabase: Database, workspaceIds: string[], viewerId: string | null = null) {
  if (!workspaceIds.length) return []
  const { rows } = await workspaceDatabase.query<LiveScope>(
    `SELECT m."userId" AS "ownerId",w.id AS "workspaceId" FROM mikka_workspaces w
     JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m.status='active'
     WHERE w.id=ANY($1::uuid[]) AND (w.kind='team' OR w."userId"=m."userId")
       AND ($2::text IS NULL OR m."userId"=$2)`, [workspaceIds, viewerId],
  )
  return rows
}

/** Called after the action's ordinary task authorization, without sending content. */
export async function documentLiveWorkspace(database: Database, workspaceDatabase: Database, issueId: string, viewerId: string) {
  const targets = await issueAudienceTargets(database, workspaceDatabase, [issueId], 'issue_document', viewerId)
  return targets.find(target => target.scope.ownerId === viewerId)?.scope.workspaceId ?? null
}

async function resolveRunLiveState(database: Database, workspaceDatabase: Database, runId: string, change: 'run' | 'thread' | 'title') {
  const kind = change === 'run' ? 'run' : 'thread'
  // Only the unique dispatcher of a child thread may cross tasks.
  const source = dialect.sqlToQuery(sql`SELECT r."userId",r."workspaceId",r."issueId",t.id AS "threadId",
      ARRAY(SELECT p.id FROM ${agentRuns} p
        WHERE ${kind === 'run'} AND coalesce(r."retryOf",r."continuesRunId",q.origin,r."parentRunId") IS NOT NULL
          AND p."userId"=r."userId" AND p."workspaceId"=r."workspaceId" AND p.id<>r.id AND (
            (p.id IN (r."retryOf",r."continuesRunId",q.origin) AND p."issueId" IS NOT DISTINCT FROM r."issueId")
            OR (p.thread_id<>t.id AND p.id=(
              SELECT any_value(c."parentRunId") FROM ${agentRuns} c
              WHERE c.thread_id=t.id AND c."userId"=r."userId" AND c."workspaceId"=r."workspaceId"
                AND c."issueId" IS NOT DISTINCT FROM r."issueId" AND c."parentRunId" IS NOT NULL
              HAVING count(DISTINCT c."parentRunId")=1)))) AS parents
    FROM ${agentRuns} r LEFT JOIN ${threads} t
      ON t.id=r.thread_id AND t.workspace_id=r."workspaceId" AND t.owner_id=r."userId"
    CROSS JOIN LATERAL (SELECT ${jsonbSafeUuid(sql`r."questionContinuation"`, 'originRunId')} AS origin) q
    WHERE r.id=${runId}`)
  const { rows: [run] } = await database.query<{ userId: string; workspaceId: string | null; issueId: string | null; threadId: string | null; parents: string[] }>(
    source.sql, source.params,
  )
  if (!run) return { targets: [], streamKeys: [runId] }
  const references = await threadLiveReferences(database, workspaceDatabase, [runId, ...run.parents], run.userId)
  const targets = new Map<string, { scope: LiveScope; events: LiveInvalidation[] }>()
  for (const reference of references) {
    if (!reference.workspaceId) continue
    let target = targets.get(reference.workspaceId)
    if (!target) {
      target = { scope: { ownerId: run.userId, workspaceId: reference.workspaceId }, events: [] }
      targets.set(reference.workspaceId, target)
    }
    target.events.push({ kind, id: reference.id })
    // Existing panels subscribe to execution keys. A Thread opened on a
    // different attempt also needs the change on its durable key.
    if (kind === 'thread' && run.threadId && run.threadId !== reference.id && run.workspaceId === reference.workspaceId)
      target.events.push({ kind, id: run.threadId })
    if (change === 'title') {
      target.events.push({ kind: 'thread_list', id: reference.workspaceId })
      if (run.issueId) target.events.push({ kind: 'task_run_list', id: reference.workspaceId })
    }
  }
  const streamKeys = [runId, ...(run.threadId ? [run.threadId] : []), ...run.parents]
  return { targets: [...targets.values()], streamKeys }
}

export async function runLiveTargets(database: Database, workspaceDatabase: Database, runId: string, change: 'run' | 'thread' | 'title') {
  return (await resolveRunLiveState(database, workspaceDatabase, runId, change)).targets
}

/** A run's panels (its owner) and its issue's thread list (the issue's members), one request per channel. */
async function runChangeState(database: Database, workspaceDatabase: Database, runId: string) {
  const { targets, streamKeys } = await resolveRunLiveState(database, workspaceDatabase, runId, 'run')
  const runStmt = dialect.sqlToQuery(sql`SELECT "issueId" FROM ${agentRuns} WHERE id=${runId}`)
  const { rows: [run] } = await database.query<{ issueId: string | null }>(runStmt.sql, runStmt.params)
  if (!run?.issueId) return { targets, streamKeys }
  const merged = new Map(targets.map(target => [JSON.stringify(target.scope), target]))
  for (const target of await issueAudienceTargets(database, workspaceDatabase, [run.issueId], 'issue_threads')) {
    const key = JSON.stringify(target.scope)
    const current = merged.get(key)
    if (current) current.events.push(...target.events); else merged.set(key, target)
  }
  return { targets: [...merged.values()], streamKeys }
}

export const documentChanged = (executor: object, issueId: string) => {
  armDueTimerAfterCommit(executor, 'run-recovery')
  return publishLiveTargets(executor, `issue_document:${issueId}`, (database, workspace) =>
    issueAudienceTargets(database, workspace, [issueId], 'issue_document'))
}
/** A semantic run write also wakes the already mounted immediate parent of a new continuation,
 * and its issue's thread list for every member who can see the issue. */
export const runChanged = (executor: object, runId: string) => {
  // A cloud run's thread-machine lifecycle waits on this instead of re-reading every 30 s (#1212).
  wakeWorkflowAfterCommit(executor, wakeTokens.threadMachine(runId))
  // Publication retries wake on a committed run transition instead of waiting for the next backoff.
  wakeWorkflowAfterCommit(executor, wakeTokens.runPublication(runId))
  armDueTimerAfterCommit(executor, 'run-recovery')
  return publishLiveTargets(executor, `run:${runId}`, async (database, workspace) => {
    const { targets, streamKeys } = await runChangeState(database, workspace, runId)
    await publishThreadStreamWithPool(database, runId, { kind: 'status', runId, extraKeys: streamKeys })
    return targets
  })
}
/** Private titles update the owner's open detail and lists in one delivery. */
export const threadTitleChanged = (executor: object, runId: string) =>
  publishLiveTargets(executor, `thread-title:${runId}`, (database, workspace) => runLiveTargets(database, workspace, runId, 'title'))

/** Stream chunks use a separate key so one final state change need not wait for the text cadence. */
export async function threadChanged(executor: object, runId: string) {
  if (!liveGatewayConfig(runtimeEnv())) return
  const databaseScope = databaseCommitScope(executor)
  return afterLiveCommit(executor, `thread:${runId}`, (database, workspace) =>
    batchStreamInvalidation(databaseScope, runId, async () => {
      const { targets, streamKeys } = await resolveRunLiveState(database, workspace, runId, 'thread')
      await publishThreadStreamWithPool(database, runId, { kind: 'delta', runId, extraKeys: streamKeys })
      await sendLiveTargets(database, targets)
    }))
}

/** Capture only from the writer's locked issue, before its scope changes. An
 * invalidation contains the already-known ID, never the old or new body. */
export async function documentScopesBeforeChange(issue: { id: string; userId: string; scope: string; workspaceId: string | null }): Promise<LiveScope[]> {
  if (!liveGatewayConfig(runtimeEnv())) return []
  try {
    const { workspacePool } = await import('../workspace-db')
    return await documentScopes(workspacePool, issue.workspaceId ? [issue.workspaceId] : [])
  } catch {
    console.warn('[live] document scope capture unavailable')
    return []
  }
}

/** Old subscriptions must reauthorize and move to the new canonical channel.
 * Membership is rechecked after COMMIT, including for previously allowed keys. */
export async function documentScopeChanged(executor: object, issueId: string, previous: LiveScope[]) {
  return publishLiveTargets(executor, `issue-scope:${issueId}`, async (pool, workspacePool) => {
    const current = await issueAudienceTargets(pool, workspacePool, [issueId], 'issue_document')
    const { rows } = previous.length ? await workspacePool.query<LiveScope>(
      `SELECT s."ownerId",s."workspaceId" FROM jsonb_to_recordset($1::jsonb) AS s("ownerId" text,"workspaceId" uuid)
        JOIN mikka_workspaces w ON w.id=s."workspaceId"
        JOIN mikka_workspace_members m ON m."workspaceId"=s."workspaceId" AND m."userId"=s."ownerId" AND m.status='active'`, [JSON.stringify(previous)]) : { rows: [] }
    const scopes = new Map([...rows, ...current.map(target => target.scope)].map(scope => [JSON.stringify(scope), scope]))
    return [...scopes.values()].map(scope => ({ scope, events: [
      { kind: 'issue_document', id: issueId }, { kind: 'factory_issue', id: issueId },
    ] }))
  })
}

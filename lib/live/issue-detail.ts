import type { PoolClient } from 'pg'
import { liveIdKey, publishLiveTargets, type Target } from './publish'
import { jsonbSafeUuidSql } from '../primitives/jsonb-predicates'
import { readIssueMetadata } from '../issue-metadata'
import { LIVE_ID, type LiveInvalidation } from '@mikka/protocol/live'
import { runtimeEnv } from '@/lib/env/server'
import { armDueTimerAfterCommit } from '../due-timer'
import { liveGatewayConfig } from './scope'

type Database = Pick<PoolClient, 'query'>

/** Connection lists are bounded by what one edit can touch; beyond this, panels catch up on their next read. */
const MAX_CONNECTED = 50

/** The tasks a task's metadata names, as its connection list reads them (app/actions/issue-operations.ts). */
export function relationIds(content: unknown): string[] {
  const metadata = readIssueMetadata(content as Parameters<typeof readIssueMetadata>[0])
  return [metadata.parentId, metadata.duplicateOfId, ...metadata.blockedByIds, ...metadata.relatedIds].filter((id): id is string => typeof id === 'string' && LIVE_ID.test(id))
}

/** Who sees an issue's members: the issue body's audience, re-checked when sent. */
export async function issueMemberTargets(database: Database, workspaceDatabase: Database, issueId: string): Promise<Target[]> {
  const { documentLiveTargets } = await import('./panels')
  return (await documentLiveTargets(database, workspaceDatabase, issueId)).map(target => ({ scope: target.scope, events: [{ kind: 'issue_members', id: issueId }] }))
}

/** A task's change shows in its own connection list and in the list of every
 * task connected to it, in either direction. Each list's key goes to that
 * task's own audience; a key carries only the task whose list to re-read. */
export async function issueRelationTargets(database: Database, workspaceDatabase: Database, issueIds: readonly string[]): Promise<Target[]> {
  const affected = await relatedIssueIds(database, issueIds)
  const { issueAudienceTargets } = await import('./panels')
  return issueAudienceTargets(database, workspaceDatabase, affected, 'issue_relations')
}

async function relatedIssueIds(database: Database, issueIds: readonly string[]) {
  const ids = [...new Set(issueIds.filter(id => LIVE_ID.test(id)))]
  if (!ids.length) return []
  const { rows: [links] } = await database.query<{ contents: unknown[]; naming: string[] }>(
    `WITH roots AS (SELECT "userId",content->'attrs' AS attrs FROM issues WHERE id=ANY($1::text[]::uuid[]))
     SELECT ARRAY(SELECT jsonb_build_object('attrs',attrs) FROM roots) AS contents,
       ARRAY(SELECT id FROM issues WHERE "userId" IN (SELECT "userId" FROM roots) AND EXISTS (
         SELECT 1 FROM (VALUES (content->'attrs'->'mikka'),(content->'attrs'->'orvilo')) AS m(metadata)
         WHERE m.metadata->>'parentId'=ANY($1::text[]) OR m.metadata->>'duplicateOfId'=ANY($1::text[])
           OR m.metadata->'blockedByIds' ?| $1::text[] OR m.metadata->'relatedIds' ?| $1::text[])
       LIMIT ${MAX_CONNECTED}) AS naming`, [ids])
  return [...new Set([...ids, ...links.contents.flatMap(relationIds), ...links.naming])].slice(0, MAX_CONNECTED)
}

// Related tasks have independent readers. Filter the entire batch on the
// application connection after the workspace connection resolves membership.
async function readableTargets(database: Database, targets: Target[]): Promise<Target[]> {
  if (!targets.length) return []
  const { rows } = await database.query<Target>(
    `SELECT scope, jsonb_agg(event ORDER BY position) AS events
     FROM jsonb_to_recordset($1::jsonb) AS t(scope jsonb, events jsonb)
     CROSS JOIN LATERAL jsonb_array_elements(t.events) WITH ORDINALITY AS e(event, position)
     WHERE mikka_resource_acl_allowed(
       'account', scope->>'ownerId', ${jsonbSafeUuidSql('scope', 'workspaceId')},
       'task', ${jsonbSafeUuidSql('event', 'id')}, 'canReadContent')
     GROUP BY scope`, [JSON.stringify(targets)])
  return rows
}

// Capture while the old policy is locked. Revoked readers still need to
// discard the known ID, but only while active in the same workspace.
export async function issueAccessChanging(executor: Database, { id, workspaceId }: { id: string; workspaceId: string }) {
  armDueTimerAfterCommit(executor, 'run-recovery')
  if (!liveGatewayConfig(runtimeEnv())) return
  const { workspacePool } = await import('../workspace-db')
  const { documentLiveTargets, issueAudienceTargets } = await import('./panels')
  const previous = await readableTargets(executor, await documentLiveTargets(executor, workspacePool, id))
  const readers = new Set(previous.filter(({ scope }) => scope.workspaceId === workspaceId).map(({ scope }) => scope.ownerId))
  return publishLiveTargets(executor, `issue_document:${id}`, async (database, workspace) => {
    const targets = await issueAudienceTargets(database, workspace, [id], 'issue_document', null, {
      workspaceId, readers, events: [{ kind: 'issue_document', id }],
    })
    const { known = [], candidates = [] } = Object.groupBy(targets.filter(({ scope }) => scope.workspaceId === workspaceId),
      ({ scope }) => readers.has(scope.ownerId) ? 'known' : 'candidates')
    return [...known, ...await readableTargets(database, candidates)]
  })
}

// A tombstone is invisible to ordinary document reads. Only prior readers who
// remain active and authorized after commit may receive the known ID.
export async function issueDeletionChanged(executor: Database, issue: { id: string; userId: string; scope: string; workspaceId: string | null }, restore: boolean) {
  const { id, workspaceId } = issue
  if (!workspaceId) return
  const { documentScopesBeforeChange, issueAudienceTargets } = await import('./panels')
  const events: LiveInvalidation[] = [{ kind: 'issue_document', id }]
  const scopes = await documentScopesBeforeChange(issue)
  const previous = await readableTargets(executor, scopes.map(scope => ({ scope, events })))
  if (restore) events.push({ kind: 'issue_relations', id })
  return publishLiveTargets(executor, `issue_document:${id}`, async (database, workspace) => {
    const related = (await relatedIssueIds(database, [id])).filter(other => other.toLowerCase() !== id)
    const targets = await issueAudienceTargets(database, workspace, related, 'issue_relations', null, {
      workspaceId, readers: new Set(previous.map(({ scope }) => scope.ownerId)), events,
    })
    return readableTargets(database, targets)
  })
}

/** A member was added to or removed from the issue. */
export const issueMembersChanged = (executor: object, issueId: string) => publishLiveTargets(executor, `issue-detail:members:${issueId}`, (database, workspace) => issueMemberTargets(database, workspace, issueId))
/** These tasks' relations, title, status, priority or deletion changed. Pass a
 * task an edit disconnected too: after COMMIT its metadata no longer names it. */
export const issueRelationsChanged = (executor: object, issueIds: readonly string[]) => publishLiveTargets(executor, `issue-detail:relations:${liveIdKey(issueIds)}`, (database, workspace) => issueRelationTargets(database, workspace, issueIds))

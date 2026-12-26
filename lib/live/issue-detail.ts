import type { PoolClient } from 'pg'
import { liveIdKey, publishLiveTargets } from './publish'
import { readIssueMetadata } from '../issue-metadata'
import { LIVE_ID, type LiveInvalidation } from '@mikka/protocol/live'
import type { LiveScope } from './scope'

type Database = Pick<PoolClient, 'query'>
type Target = { scope: LiveScope; events: LiveInvalidation[] }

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
  const { rows } = await database.query<{ id: string; userId: string; content: unknown }>(
    `SELECT id,"userId",jsonb_build_object('attrs',content->'attrs') AS content FROM issues WHERE id=ANY($1::uuid[])`, [ids])
  const owners = [...new Set(rows.map(row => row.userId))]
  const { rows: naming } = owners.length ? await database.query<{ id: string }>(
    `SELECT id FROM issues WHERE "userId"=ANY($1::text[]) AND EXISTS (
       SELECT 1 FROM (VALUES (content->'attrs'->'mikka'),(content->'attrs'->'orvilo')) AS m(metadata)
       WHERE m.metadata->>'parentId'=ANY($2::text[]) OR m.metadata->>'duplicateOfId'=ANY($2::text[])
         OR m.metadata->'blockedByIds' ?| $2::text[] OR m.metadata->'relatedIds' ?| $2::text[])
     LIMIT ${MAX_CONNECTED}`, [owners, ids]) : { rows: [] }
  return [...new Set([...ids, ...rows.flatMap(row => relationIds(row.content)), ...naming.map(row => row.id)])].slice(0, MAX_CONNECTED)
}

// Related tasks have independent readers. Filter the entire batch on the
// application connection after the workspace connection resolves membership.
async function readableTargets(database: Database, targets: Target[]): Promise<Target[]> {
  if (!targets.length) return []
  const { rows } = await database.query<Target>(
    `SELECT scope, jsonb_agg(event ORDER BY position) AS events
     FROM jsonb_to_recordset($1::jsonb) AS t(scope jsonb, events jsonb)
     CROSS JOIN LATERAL jsonb_array_elements(t.events) WITH ORDINALITY AS e(event, position)
     WHERE mikka_resource_acl_allowed('account',scope->>'ownerId',(scope->>'workspaceId')::uuid,
                                      'task',(event->>'id')::uuid,'canReadContent')
     GROUP BY scope`, [JSON.stringify(targets)])
  return rows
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
    const { workspaceScopes, mergeTargets } = await import('./lists')
    const related = (await relatedIssueIds(database, [id])).filter(other => other.toLowerCase() !== id)
    const targets = await issueAudienceTargets(database, workspace, related, 'issue_relations')
    const active = await workspaceScopes(workspace, workspaceId, previous.map(({ scope }) => scope.ownerId))
    for (const scope of active) targets.push({ scope, events })
    return readableTargets(database, mergeTargets(targets))
  })
}

/** A member was added to or removed from the issue. */
export const issueMembersChanged = (executor: object, issueId: string) => publishLiveTargets(executor, `issue-detail:members:${issueId}`, (database, workspace) => issueMemberTargets(database, workspace, issueId))
/** These tasks' relations, title, status, priority or deletion changed. Pass a
 * task an edit disconnected too: after COMMIT its metadata no longer names it. */
export const issueRelationsChanged = (executor: object, issueIds: readonly string[]) => publishLiveTargets(executor, `issue-detail:relations:${liveIdKey(issueIds)}`, (database, workspace) => issueRelationTargets(database, workspace, issueIds))

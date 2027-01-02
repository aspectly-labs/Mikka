import { and, eq, exists, sql, type SQL } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { issues } from '@/lib/db/schema'
import { resourceAccessPredicate } from '@/lib/resource-access/predicate'
import { ActionFailureError } from '@/lib/action-error'
import { pullRequestSchema, readIssueMetadata } from '@/lib/issue-metadata'
import { jsonbSafeUuidExprSql } from './primitives/jsonb-predicates'
import { parseJsonResult } from './primitives/json'

/** Backend relation-picker search. Authorization is applied before the SQL limit,
 * with owner-only personal tasks, active workspace membership and no 100-row cap.
 * Pagination retains PostgreSQL microseconds; no hidden result scan window. */
export const RELATION_DEPTH_LIMIT = 20
const SEARCH_LIMIT_DEFAULT = 20
const SEARCH_LIMIT_MAX = 50
const RELATION_KINDS = ['parent', 'child', 'related', 'blockedBy', 'blocks', 'duplicate'] as const
export type RelationKind = typeof RELATION_KINDS[number]

/** A drizzle database or transaction; the DB tests pass a transaction they roll back. */
type Db = Pick<NodePgDatabase<Record<string, unknown>>, 'select' | 'execute'>
const meta = sql`coalesce(${issues.content}->'attrs'->'mikka', ${issues.content}->'attrs'->'orvilo')`
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u

export type SearchQuery =
  | { kind: 'recent' }
  | { kind: 'number'; number: number }
  | { kind: 'identifier'; identifier: string }
  | { kind: 'title'; text: string }
  | { kind: 'pull'; url: string }

export class SearchInputError extends Error {
  constructor(public code: 'searchQueryTooShort' | 'searchQueryTooLong' | 'searchInvalidParam') { super(code) }
}

/** Classifies q. Throws SearchInputError for a single non-CJK character or an over-long query. */
export function parseSearchQuery(raw: string | null | undefined): SearchQuery {
  const text = (raw ?? '').trim()
  if (!text) return { kind: 'recent' }
  if (text.length > 200) throw new SearchInputError('searchQueryTooLong')
  if (text.startsWith('https://github.com/') && pullRequestSchema.shape.url.safeParse(text).success) {
    return { kind: 'pull', url: text.replace(/\/$/, '').toLowerCase() }
  }
  const number = /^([1-9]\d{0,8})$/.exec(text)
  if (number) return { kind: 'number', number: Number(number[1]) }
  if (/^[a-z][a-z0-9_]{0,63}-[1-9]\d{0,15}$/i.test(text)) return { kind: 'identifier', identifier: text.toUpperCase() }
  if ([...text].length === 1 && !CJK.test(text)) throw new SearchInputError('searchQueryTooShort')
  return { kind: 'title', text }
}

export type SearchParams = {
  query: SearchQuery
  issueId: string | null
  excludeId: string | null
  excludeDescendants: boolean
  excludeAncestors: boolean
  relationKind: RelationKind | null
  workspaceId: string | null
  limit: number
  cursor: { updatedAt: string; id: string } | null
}

/**
 * The cursor carries updatedAt at Postgres' full microsecond precision (cursorKey, rendered by
 * the database as UTC text). A JS Date only keeps milliseconds, so a cursor built from one would
 * skip rows whose updatedAt differs from the last row only below the millisecond.
 */
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/
const cursorKey = sql<string>`to_char("updatedAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

export function encodeCursor(row: { cursorKey: string; id: string }) {
  return Buffer.from(JSON.stringify({ u: row.cursorKey, i: row.id })).toString('base64url')
}

function decodeCursor(value: string) {
  const decoded = parseJsonResult(Buffer.from(value, 'base64url').toString('utf8'))
  if (!decoded.ok || !decoded.value || typeof decoded.value !== 'object') return null
  const parsed = decoded.value as { u?: unknown; i?: unknown }
  if (typeof parsed.u !== 'string' || !CURSOR_TIME.test(parsed.u) || typeof parsed.i !== 'string' || !UUID.test(parsed.i)) return null
  return { updatedAt: parsed.u, id: parsed.i }
}

/** Parses URLSearchParams into SearchParams, or throws SearchInputError. */
export function parseSearchParams(params: URLSearchParams): SearchParams {
  const uuid = (name: string) => {
    const value = params.get(name)
    if (!value) return null
    if (!UUID.test(value)) throw new SearchInputError('searchInvalidParam')
    return value
  }
  const flag = (name: string) => {
    const value = params.get(name)
    if (value === null || value === '' || value === 'false' || value === '0') return false
    if (value === 'true' || value === '1') return true
    throw new SearchInputError('searchInvalidParam')
  }
  const limitText = params.get('limit')
  const limit = limitText === null ? SEARCH_LIMIT_DEFAULT : Number(limitText)
  if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_LIMIT_MAX) throw new SearchInputError('searchInvalidParam')
  const relationKind = params.get('relationKind')
  if (relationKind && !RELATION_KINDS.includes(relationKind as RelationKind)) throw new SearchInputError('searchInvalidParam')
  const cursorText = params.get('cursor')
  const cursor = cursorText ? decodeCursor(cursorText) : null
  if (cursorText && !cursor) throw new SearchInputError('searchInvalidParam')
  const excludeId = uuid('excludeId')
  const excludeDescendants = flag('excludeDescendants'), excludeAncestors = flag('excludeAncestors')
  if ((excludeDescendants || excludeAncestors) && !excludeId) throw new SearchInputError('searchInvalidParam')
  return { query: parseSearchQuery(params.get('q')), issueId: uuid('issueId'), excludeId, excludeDescendants, excludeAncestors, relationKind: relationKind as RelationKind | null, workspaceId: uuid('workspaceId'), limit, cursor }
}

/**
 * `id = any($1)` binds the whole list as one array parameter, so the statement stays the same
 * size however many ids there are. Past roughly 2000 ids, switch to a temp table or a
 * VALUES join so the planner sees row estimates instead of one big array.
 */
export function idIn(column: SQL | typeof issues.id, ids: string[]) {
  return sql`${column} = any(${`{${ids.join(',')}}`}::uuid[])`
}

/**
 * One recursive CTE for both directions. It walks one level past the cap so we know whether
 * the cap cut the walk short; rows at depth RELATION_DEPTH_LIMIT + 1 are reported via
 * `truncated` but not excluded.
 */
export function relationClosureQuery(id: string, ownerId: string, direction: 'descendants' | 'ancestors', visibility: SQL = sql`false`) {
  const step = direction === 'descendants'
    ? sql`join walk w on (coalesce(issues.content->'attrs'->'mikka', issues.content->'attrs'->'orvilo')->>'parentId') = w.id::text`
    : sql`join walk w on issues.id::text = w.parent_id`
  return sql`with recursive walk(id, parent_id, depth) as (
      select issues.id, coalesce(issues.content->'attrs'->'mikka', issues.content->'attrs'->'orvilo')->>'parentId', 0
      from issues where issues.id = ${id} and issues."userId" = ${ownerId} and ${visibility}
      union all
      select issues.id, coalesce(issues.content->'attrs'->'mikka', issues.content->'attrs'->'orvilo')->>'parentId', w.depth + 1
      from issues ${step}
      where issues."userId" = ${ownerId} and ${visibility} and w.depth <= ${RELATION_DEPTH_LIMIT}
    )
    select id, max(depth)::int as depth from walk where depth > 0 group by id`
}

async function relationClosure(db: Db, id: string, ownerId: string, direction: 'descendants' | 'ancestors', visibility: SQL = sql`false`) {
  const result = await db.execute<{ id: string; depth: number }>(relationClosureQuery(id, ownerId, direction, visibility))
  const rows = result.rows
  return { ids: rows.filter(row => row.depth <= RELATION_DEPTH_LIMIT).map(row => row.id), truncated: rows.some(row => row.depth > RELATION_DEPTH_LIMIT) }
}

type Metadata = { number?: number; parentId?: string | null; blockedByIds?: string[]; relatedIds?: string[]; duplicateOfId?: string | null }
type CurrentIssue = { id: string; ownerId: string; metadata: Metadata }

/** The relation `row` already has with `current`, preferring `preferred` when several hold. */
export function existingRelation(current: CurrentIssue, row: { id: string; metadata: Metadata }, preferred: RelationKind | null = null): RelationKind | null {
  const holds: Record<RelationKind, boolean> = {
    parent: current.metadata.parentId === row.id,
    child: row.metadata.parentId === current.id,
    blockedBy: (current.metadata.blockedByIds ?? []).includes(row.id),
    blocks: (row.metadata.blockedByIds ?? []).includes(current.id),
    related: (current.metadata.relatedIds ?? []).includes(row.id) || (row.metadata.relatedIds ?? []).includes(current.id),
    duplicate: current.metadata.duplicateOfId === row.id,
  }
  if (preferred && holds[preferred]) return preferred
  return RELATION_KINDS.find(kind => holds[kind]) ?? null
}

export function escapeLike(text: string) {
  return text.replace(/[\\%_]/g, match => '\\' + match)
}

function searchCondition(query: SearchQuery): SQL | undefined {
  // Number and substring lookups have dedicated expression / pg_trgm indexes.
  if (query.kind === 'number') return sql`(${meta}->>'number') = ${String(query.number)}`
  if (query.kind === 'identifier') return sql`(${issues.issuedIdentifier}=${query.identifier} OR EXISTS (
    SELECT 1 FROM task_identifier_aliases a WHERE a."issueId"=${issues.id} AND a."workspaceId"=${issues.workspaceId} AND a.identifier=${query.identifier}
  ))`
  if (query.kind === 'pull') return sql`exists (
    select 1 from task_pull_links link where link."issueId" = ${issues.id} and lower(link.url) = ${query.url}
  )`
  if (query.kind === 'title') return sql`${issues.title} ilike ${'%' + escapeLike(query.text) + '%'}`
  return undefined
}

type SearchRow = { id: string; ownerId: string; ownerName: string | null; scope: 'personal' | 'workspace'; title: string; status: string; priority: string; revision: number; updatedAt: Date; cursorKey: string; metadata: Metadata; issuedIdentifier: string | null }

type SearchTransportRow = [string, string, string | null, 'personal' | 'workspace', string, string, string, number, string, Metadata | null, string | null]

/** One page of already-authorized rows; visibility is part of SQL before LIMIT. */
async function fetchCandidates(db: Db, input: { userId: string; visibility: SQL; excludedIds: string[]; query: SearchQuery; cursor: { updatedAt: string; id: string } | null; limit: number; visibilityExcludesDeleted?: boolean }) {
  // A single transport row avoids repeating the row/column protocol overhead.
  // Authorization and the full-precision ordering still happen before LIMIT.
  // The UTC microsecond cursor also carries the public timestamp; send it once.
  // A scalar name lookup keeps this page projection on the single issues table.
  const page = db.select({
    v: sql<SearchTransportRow>`jsonb_build_array(id,"userId",(select name from "user" where "user".id=issues."userId"),scope,title,status,priority,revision,${cursorKey},${meta},"issuedIdentifier")`.as('v'),
  }).from(issues)
    .where(and(
      input.visibility,
      input.visibilityExcludesDeleted ? undefined : sql`(${meta}->>'deletedAt') is null`,
      searchCondition(input.query),
      input.excludedIds.length ? sql`not (${idIn(issues.id, input.excludedIds)})` : undefined,
      input.cursor ? sql`(${issues.updatedAt}, ${issues.id}) < (${input.cursor.updatedAt}::timestamptz, ${input.cursor.id}::uuid)` : undefined,
    ))
    .orderBy(sql`"updatedAt" desc, id desc`).limit(input.limit).as('q')
  // Keep the already-issued identifier in this authorized page. Team changes
  // and owner prefix settings are neither naming nor authorization sources.
  const [packed] = await db.select({
    data: sql<SearchTransportRow[] | null>`jsonb_agg(q.v order by (q.v->>8)::timestamptz desc,${sql.raw(jsonbSafeUuidExprSql('q.v->>0'))} desc)`,
  }).from(page)
  return (packed.data ?? []).map(([id, ownerId, ownerName, scope, title, status, priority, revision, cursorKey, metadata, issuedIdentifier]): SearchRow => ({
    id, ownerId, ownerName, scope, title, status, priority, revision, updatedAt: new Date(cursorKey), cursorKey,
    metadata: metadata ?? {}, issuedIdentifier,
  }))
}

export type SearchResultItem = {
  id: string; identifier: string | null; title: string; status: string; priority: string
  ownerId: string; ownerName: string | null; parentId: string | null; revision: number; updatedAt: string
  existingRelation: RelationKind | null; canRelate: boolean
}

/** Search only authorized rows. No total-count side channel or post-limit filtering. */
export async function searchIssues(db: Db, input: { userId: string; params: SearchParams; workspaceId: string; botId?: string | null }) {
  const { issueVisibility } = await import('@/lib/issue-visibility')
  const { taskIdentifiers } = await import('@/lib/task-identifier-server')
  const { params, userId } = input
  const { predicate: visible } = await issueVisibility(userId, false, input.workspaceId)
  const predicate = input.botId
    ? and(visible, exists((await import('@/lib/task-dispatches')).taskFactories(userId, input.botId)))!
    : visible
  const anchors = [...new Set([params.issueId, params.excludeId].filter((id): id is string => !!id))]
  const anchorRows = anchors.length ? await db.select().from(issues).where(and(idIn(issues.id, anchors), predicate)) : []
  if (anchorRows.length !== anchors.length) throw new ActionFailureError('issueNotFound')
  let candidatePredicate = predicate
  let query = params.query
  if (query.kind === 'identifier') {
    const { resolveTaskIdentifierAlias } = await import('@/lib/task-identity-store')
    const resolved = await resolveTaskIdentifierAlias({ workspaceId: input.workspaceId, identifier: query.identifier }, db)
    if (resolved.kind === 'found') {
      candidatePredicate = and(predicate, eq(issues.id, resolved.issueId))!
      query = { kind: 'recent' }
    } else if (resolved.kind === 'missing' && /^(ORV|MIK)-[1-9]\d{0,8}$/.test(query.identifier)) {
      // The pre-prefix UI accepted ORV/MIK plus the owner's numeric counter.
      // Retain that search only when there is no real identifier to resolve.
      query = { kind: 'number', number: Number(query.identifier.split('-')[1]) }
    } else return { items: [] as SearchResultItem[], nextCursor: null, truncated: false }
  }
  const currentRow = anchorRows.find(row => row.id === params.issueId)
  const current = currentRow ? { id: currentRow.id, ownerId: currentRow.userId, metadata: readIssueMetadata(currentRow.content) } : null
  const excluded = new Set<string>()
  let truncated = false
  if (params.excludeId) {
    excluded.add(params.excludeId)
    const anchor = anchorRows.find(row => row.id === params.excludeId)!
    for (const direction of ['descendants', 'ancestors'] as const) {
      if (!(direction === 'descendants' ? params.excludeDescendants : params.excludeAncestors)) continue
      const closure = await relationClosure(db, anchor.id, anchor.userId, direction, predicate)
      closure.ids.forEach(id => excluded.add(id))
      truncated ||= closure.truncated
    }
  }
  const rows = await fetchCandidates(db, { userId, visibility: candidatePredicate, excludedIds: [...excluded], query, cursor: params.cursor, limit: params.limit + 1, visibilityExcludesDeleted: true })
  const page = rows.slice(0, params.limit)
  // A relation write checks canSteer on both Tasks. Resolve the same capability
  // for only this page and its anchor; a plain search needs no relation grants.
  const relatedIds = current ? page.filter(row => row.ownerId === current.ownerId && row.id !== current.id).map(row => row.id) : []
  const steerable = new Set(current && relatedIds.length
    ? (await db.select({ id: issues.id }).from(issues).where(and(
      idIn(issues.id, [current.id, ...relatedIds]),
      eq(issues.workspaceId, input.workspaceId),
      resourceAccessPredicate(userId, issues.workspaceId, 'task', issues.id, 'canSteer'),
    ))).map(row => row.id)
    : [])
  const identifiers = await taskIdentifiers(page.map(row => ({ id: row.id, ownerId: row.ownerId, scope: row.scope, number: row.metadata.number, issuedIdentifier: row.issuedIdentifier })))
  return {
    items: page.map((row): SearchResultItem => ({
      id: row.id, identifier: identifiers.get(row.id) ?? null,
      title: row.title, status: row.status, priority: row.priority,
      ownerId: row.ownerId, ownerName: row.ownerName,
      parentId: row.metadata.parentId ?? null, revision: row.revision, updatedAt: row.updatedAt.toISOString(),
      existingRelation: current ? existingRelation(current, row, params.relationKind) : null,
      canRelate: !!current && row.id !== current.id && row.ownerId === current.ownerId
        && steerable.has(current.id) && steerable.has(row.id),
    })),
    nextCursor: rows.length > params.limit ? encodeCursor(page[page.length - 1]) : null,
    truncated,
  }
}

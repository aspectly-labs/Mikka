export const UUID = `'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`
/** The continuation origin as a uuid, only when well-formed, so it compares to the primary key. */
const ORIGIN = (alias: string) => `(CASE WHEN ${alias}."questionContinuation"->>'originRunId' ~ ${UUID} THEN (${alias}."questionContinuation"->>'originRunId')::uuid END)`
// Expose indexed equality for a single thread. Edge joins need the null-safe pairwise comparison.
const threadIssue = (source: string) =>
  `(r."issueId"=${source}."issueId" OR (r."issueId" IS NULL AND ${source}."issueId" IS NULL))`
/** Every read model follows the same owner, issue and immutable tenant fence. */
function sameScope(child: string, parent: string, issue = `${parent}."issueId" IS NOT DISTINCT FROM ${child}."issueId"`) {
  return `${parent}."userId" = ${child}."userId" AND ${issue}
    AND ${parent}."workspaceId" = ${child}."workspaceId"`
}

const PARENT = (child: string, parent: string, origin = `${child}.origin`) => `${parent}.id IN (${origin}, ${child}."retryOf", ${child}."continuesRunId")
  AND ${sameScope(child, parent)}`

/** Membership comes only from thread_id. Edges validate the root and detect
 * broken bindings. A cycle must contain at least one non-increasing step. */
export function runChainSql(scope: string, threadId?: string) {
  // Single-thread reads expand only their own edges. Look for a split binding
  // in both directions so an unbound child cannot disappear from a stop.
  const nodes = threadId ? 'runs' : 'scoped_runs'
  const conflicts = threadId ? `SELECT 1 FROM scoped_runs other
          WHERE other.thread_id IS DISTINCT FROM ${threadId} AND (
            other."continuesRunId" IN (SELECT id FROM runs) OR other."retryOf" IN (SELECT id FROM runs)
            OR other.origin IN (SELECT id FROM runs)
            OR other.id IN (SELECT unnest(ARRAY[origin,"retryOf","continuesRunId"]) FROM runs))`
    : `SELECT 1 FROM edges f CROSS JOIN LATERAL (VALUES (f.child_thread),(f.parent_thread)) conflict(id)
          WHERE f.child_thread IS DISTINCT FROM f.parent_thread AND conflict.id=r.thread_id`
  return `
    scoped_runs AS NOT MATERIALIZED (
      SELECT r.id, r.thread_id, r."userId", r."issueId", r."workspaceId", r."createdAt",
        ${ORIGIN('r')} AS origin, r."retryOf", r."continuesRunId"
      FROM agent_runs r WHERE r.kind<>'group_chat' AND (${scope})
    ), runs AS (
      SELECT * FROM scoped_runs WHERE thread_id${threadId ? `=${threadId}` : ' IS NOT NULL'}
    ), edges AS (
      SELECT c.id AS child,p.id AS parent,c.thread_id AS child_thread,p.thread_id AS parent_thread,
        (p."createdAt",p.id) >= (c."createdAt",c.id) AS reversed
      FROM (SELECT *,unnest(ARRAY[origin,"retryOf","continuesRunId"]) AS parent FROM ${nodes}) c
      JOIN ${nodes} p ON p.id=c.parent AND ${sameScope('c','p')}
    ), cycle_probe AS (
      SELECT child AS start,parent AS node FROM edges WHERE reversed AND child_thread=parent_thread
      UNION
      SELECT p.start,e.parent FROM cycle_probe p JOIN edges e ON e.child=p.node AND e.child_thread=e.parent_thread
    ), bound_roots AS (
      SELECT r.thread_id, min(r.id::text) FILTER (WHERE e.child IS NULL)::uuid AS root
      FROM runs r JOIN threads t ON t.id=r.thread_id
      LEFT JOIN edges e ON e.child=r.id
      GROUP BY r.thread_id,t.workspace_id,t.owner_id,t.issue_id
      HAVING count(*) FILTER (WHERE e.child IS NULL)=1
        AND bool_and(t.owner_id=r."userId" AND t.workspace_id=r."workspaceId"
          AND t.issue_id IS NOT DISTINCT FROM r."issueId")
        AND NOT EXISTS (SELECT 1 FROM agent_runs other
          WHERE other.thread_id=r.thread_id AND other."workspaceId"=t.workspace_id
            AND other."userId"=t.owner_id AND other."issueId" IS DISTINCT FROM t.issue_id)
        AND NOT EXISTS (${conflicts})
        AND NOT EXISTS (SELECT 1 FROM cycle_probe p JOIN runs x ON x.id=p.start
          WHERE p.start=p.node AND x.thread_id=r.thread_id)
    ), assigned AS (
      SELECT r.id,b.root,r.thread_id,r."createdAt" FROM runs r JOIN bound_roots b USING (thread_id)
    )`
}

/** Prefer continuations over their root even with equal or skewed timestamps. */
export function latestThreadRunsSql(scope: string) {
  return `${runChainSql(scope)}, latest AS (
    SELECT DISTINCT ON (a.root) a.root,a.thread_id,r.id,r.status,r."createdAt",
      max(greatest(r."lastReplyAt",r."updatedAt",r."createdAt")) OVER (PARTITION BY a.root) AS touched
    FROM assigned a JOIN agent_runs r ON r.id=a.id
    ORDER BY a.root,(a.id=a.root),r."createdAt" DESC,r.id DESC
  )`
}

/** Only a validated root can select the members of a lifecycle mutation. */
export const rootMembersSql = `SELECT members.id,root.id AS root FROM agent_runs root
  CROSS JOIN LATERAL (
    WITH RECURSIVE ${runChainSql(sameScope('root', 'r', threadIssue('root')), 'root.thread_id')}
    SELECT id FROM assigned WHERE assigned.root=root.id
  ) members`

/** SQL predicate identifying a thread's root execution row (no parent link within the same owner/issue/workspace). */
export function isThreadRootSql(alias: string) {
  return `(${alias}.thread_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_runs parent WHERE parent.kind<>'group_chat' AND ${PARENT(alias, 'parent', ORIGIN(alias))}))`
}

/** Shared by chain readers and lifecycle mutations. Uses run ID and owner as $1–$2. */
export function selectedChainSql() {
  return `start AS (
      SELECT "issueId","workspaceId",thread_id FROM agent_runs WHERE id = $1::uuid AND "userId" = $2 AND "workspaceId" IS NOT NULL AND thread_id IS NOT NULL AND kind<>'group_chat'
    ), ${runChainSql(`r."userId" = $2 AND EXISTS (SELECT 1 FROM start s WHERE ${threadIssue('s')} AND r."workspaceId"=s."workspaceId")`,
      '(SELECT thread_id FROM start)')}`
}

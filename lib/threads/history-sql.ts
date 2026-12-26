export const RUN_CHAIN_MAX_DEPTH = 64

export const UUID = `'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`
/** The continuation origin as a uuid, only when well-formed, so it compares to the primary key. */
export const ORIGIN = (alias: string) => `(CASE WHEN ${alias}."questionContinuation"->>'originRunId' ~ ${UUID} THEN (${alias}."questionContinuation"->>'originRunId')::uuid END)`
/** Every read model follows the same owner, issue and immutable tenant fence. */
function sameScope(child: string, parent: string) {
  return `${parent}."userId" = ${child}."userId" AND ${parent}."issueId" IS NOT DISTINCT FROM ${child}."issueId"
    AND ${parent}."workspaceId" = ${child}."workspaceId"`
}

export const PARENT = (child: string, parent: string, origin = `${child}.origin`) => `${parent}.id IN (${origin}, ${child}."retryOf", ${child}."continuesRunId")
  AND ${sameScope(child, parent)}`

/** Single-history reads can use agent_runs_thread_id_idx. Widen only if
 * the anchor is historical or a parent link crosses the binding boundary.
 * Check both directions so an unbound child cannot disappear from a stop. */
function historyMembersSql(threadId?: string) {
  if (!threadId) return 'runs AS (SELECT * FROM scoped_runs)'
  return `direct AS (
      SELECT * FROM scoped_runs WHERE thread_id=${threadId}
    ), runs AS (
      SELECT * FROM direct
      UNION ALL
      SELECT * FROM scoped_runs WHERE ${threadId} IS NULL
        OR (thread_id IS DISTINCT FROM ${threadId} AND EXISTS (
          SELECT 1 FROM scoped_runs other WHERE other.thread_id IS DISTINCT FROM ${threadId}
            AND (other."continuesRunId" IN (SELECT id FROM direct)
              OR other."retryOf" IN (SELECT id FROM direct)
              OR other.origin IN (SELECT id FROM direct)
              OR other.id IN (SELECT unnest(ARRAY[origin,"retryOf","continuesRunId"]) FROM direct))
        ))
    )`
}

/** Each persisted Thread supplies its members directly. Only walk across
 * missing bindings during backfill. UNION deduplicates (id, thread_id) even
 * if a damaged graph loops. A second binding on either side of an edge,
 * multiple roots or a cycle invalidate the whole Thread.
 *
 * A cycle must have an edge that goes against (createdAt, id). Check only
 * those edges for a return path, so ordinary histories need no ancestry walk.
 * The depth cap remains exclusive to histories with no binding at all. */
export function runChainSql(scope: string, depth: string, threadId?: string) {
  return `
    scoped_runs AS NOT MATERIALIZED (
      SELECT r.id, r.thread_id, r."userId", r."issueId", r."workspaceId", r."createdAt",
        ${ORIGIN('r')} AS origin, r."retryOf", r."continuesRunId"
      FROM agent_runs r WHERE r.kind<>'group_chat' AND (${scope})
    ), ${historyMembersSql(threadId)}, edges AS (
      SELECT DISTINCT c.id AS child, p.id AS parent, c.thread_id AS child_thread, p.thread_id AS parent_thread,
        (p."createdAt",p.id) >= (c."createdAt",c.id) AS reversed
      FROM runs c
      CROSS JOIN LATERAL (VALUES (c.origin),(c."retryOf"),(c."continuesRunId")) link(id)
      JOIN runs p ON p.id=link.id AND ${sameScope('c', 'p')}
    ), gaps AS (
      SELECT child AS source,parent AS target FROM edges WHERE parent_thread IS NULL
      UNION ALL
      SELECT parent,child FROM edges WHERE child_thread IS NULL
    ), members AS (
      SELECT id,thread_id FROM runs WHERE thread_id IS NOT NULL
      UNION
      SELECT g.target,m.thread_id FROM members m JOIN gaps g ON g.source=m.id
    ), cycle_probe AS (
      SELECT e.child AS start,e.parent AS node FROM edges e
      WHERE e.reversed AND EXISTS (SELECT 1 FROM members m WHERE m.id=e.child)
      UNION
      SELECT p.start,e.parent FROM cycle_probe p JOIN edges e ON e.child=p.node
    ), conflicts AS (
      SELECT c.thread_id AS child_thread,p.thread_id AS parent_thread
      FROM edges e JOIN members c ON c.id=e.child JOIN members p ON p.id=e.parent
      WHERE c.thread_id<>p.thread_id
    ), bound_roots AS (
      SELECT m.thread_id, min(m.id::text) FILTER (WHERE e.child IS NULL) AS root
      FROM members m JOIN runs r ON r.id=m.id
      JOIN threads t ON t.id=m.thread_id
      LEFT JOIN edges e ON e.child=m.id
      GROUP BY m.thread_id,t.workspace_id,t.owner_id,t.issue_id
      HAVING count(*) FILTER (WHERE e.child IS NULL)=1
        AND bool_and(t.owner_id=r."userId" AND t.workspace_id=r."workspaceId"
          AND t.issue_id IS NOT DISTINCT FROM r."issueId")
        AND NOT EXISTS (SELECT 1 FROM agent_runs other
          WHERE other.thread_id=m.thread_id AND other."workspaceId"=t.workspace_id
            AND other."userId"=t.owner_id AND other."issueId" IS DISTINCT FROM t.issue_id)
        AND NOT EXISTS (SELECT 1 FROM conflicts f WHERE m.thread_id IN (f.child_thread,f.parent_thread))
        AND NOT EXISTS (SELECT 1 FROM cycle_probe p JOIN members x ON x.id=p.start
          WHERE p.start=p.node AND x.thread_id=m.thread_id)
    ), up AS (
      SELECT id AS start, id AS node, 0 AS depth FROM runs r
      WHERE r.thread_id IS NULL AND NOT EXISTS (SELECT 1 FROM members m WHERE m.id=r.id)
      UNION
      SELECT u.start, e.parent, u.depth + 1
      FROM up u JOIN edges e ON e.child = u.node
      WHERE u.depth < ${depth}
    ), legacy AS (
      SELECT DISTINCT ON (u.start) u.start AS id, u.node AS root,
        EXISTS (SELECT 1 FROM up tail JOIN edges e ON e.child=tail.node
          WHERE tail.start=u.start AND tail.depth=${depth}) AS "depthExceeded"
      FROM up u JOIN runs n ON n.id = u.node
      ORDER BY u.start, u.depth DESC, n."createdAt", n.id
    ), assigned AS (
      SELECT m.id,b.root::uuid AS root,false AS "depthExceeded",m.thread_id
      FROM members m JOIN bound_roots b ON b.thread_id=m.thread_id
      UNION ALL
      SELECT id,root,"depthExceeded",NULL::uuid AS thread_id FROM legacy
    )`
}

/** History of an authorized root for lifecycle, budget and interop readers. */
export const threadHistorySql = `WITH RECURSIVE ${runChainSql(sameScope('root', 'r'), String(RUN_CHAIN_MAX_DEPTH), 'root.thread_id')},
  history AS (
    SELECT r.id,r."createdAt",r.thread_id,r.status
    FROM assigned a JOIN agent_runs r ON r.id=a.id
    WHERE a.root=root.id AND NOT a."depthExceeded"
  )`

/** SQL predicate identifying a thread's root execution row (no parent link within the same owner/issue/workspace). */
export function isThreadRootSql(alias: string) {
  return `NOT EXISTS (SELECT 1 FROM agent_runs parent WHERE ${PARENT(alias, 'parent', ORIGIN(alias))})`
}

/** Shared by chain readers and lifecycle mutations. Uses run ID, owner and depth as $1–$3. */
export function selectedChainSql() {
  return `start AS (
      SELECT "issueId","workspaceId",thread_id FROM agent_runs WHERE id = $1::uuid AND "userId" = $2 AND "workspaceId" IS NOT NULL
    ), ${runChainSql(`r."userId" = $2 AND EXISTS (SELECT 1 FROM start s WHERE r."issueId" IS NOT DISTINCT FROM s."issueId" AND r."workspaceId"=s."workspaceId")`,
      '$3', '(SELECT thread_id FROM start)')},
    selected AS (
      SELECT * FROM assigned WHERE root = (SELECT root FROM assigned WHERE id = $1::uuid)
    )`
}

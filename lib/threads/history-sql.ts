export const RUN_CHAIN_MAX_DEPTH = 64

export const UUID = `'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`
/** The continuation origin as a uuid, only when well-formed, so it compares to the primary key. */
export const ORIGIN = (alias: string) => `(CASE WHEN ${alias}."questionContinuation"->>'originRunId' ~ ${UUID} THEN (${alias}."questionContinuation"->>'originRunId')::uuid END)`
/** Every read model follows the same owner, issue and immutable tenant fence. */
export const PARENT = (child: string, parent: string, origin = `${child}.origin`) => `${parent}.id IN (${origin}, ${child}."retryOf", ${child}."continuesRunId")
  AND ${parent}."userId" = ${child}."userId" AND ${parent}."issueId" IS NOT DISTINCT FROM ${child}."issueId"
  AND ${parent}."workspaceId" = ${child}."workspaceId"`

/** Descendants of an already scoped agent_runs row aliased as root.
 * Include Factory answers, retries and continuations, leaving forks separate. */
export const threadHistorySql = `WITH RECURSIVE history AS (
  SELECT root.id, root."userId", root."workspaceId", root."issueId", root."createdAt",
         root.thread_id, root.status, 0 AS depth
  UNION
  SELECT c.id, c."userId", c."workspaceId", c."issueId", c."createdAt",
         c.thread_id, c.status, history.depth + 1
  FROM history JOIN agent_runs c ON ${PARENT('c', 'history', ORIGIN('c'))}
  WHERE history.depth < ${RUN_CHAIN_MAX_DEPTH}
)`

/** SQL predicate identifying a thread's root execution row (no parent link within the same owner/issue/workspace). */
export function isThreadRootSql(alias: string) {
  return `NOT EXISTS (SELECT 1 FROM agent_runs parent WHERE ${PARENT(alias, 'parent', ORIGIN(alias))})`
}

/**
 * Every run in scope with its chain root. `scope` filters agent_runs aliased `r`;
 * parameters $1..$n belong to the caller, `depth` is the depth-cap placeholder.
 */
export function runChainSql(scope: string, depth: string) {
  return `
    runs AS (
      SELECT r.id, r."userId", r."issueId", r."workspaceId", r."createdAt", ${ORIGIN('r')} AS origin, r."retryOf", r."continuesRunId" FROM agent_runs r WHERE ${scope}
    ), edges AS (
      SELECT DISTINCT c.id AS child, p.id AS parent FROM runs c JOIN runs p
        ON ${PARENT('c', 'p')}
    ), up AS (
      SELECT id AS start, id AS node, 0 AS depth FROM runs
      UNION
      SELECT u.start, e.parent, u.depth + 1
      FROM up u JOIN edges e ON e.child = u.node
      WHERE u.depth < ${depth}
    ), assigned AS (
      SELECT DISTINCT ON (u.start) u.start AS id, u.node AS root,
        EXISTS (SELECT 1 FROM up tail JOIN edges e ON e.child=tail.node
          WHERE tail.start=u.start AND tail.depth=${depth}) AS "depthExceeded"
      FROM up u JOIN runs n ON n.id = u.node
      ORDER BY u.start, u.depth DESC, n."createdAt", n.id
    )`
}

/** Shared by chain readers and lifecycle mutations. Uses run ID, owner and depth as $1–$3. */
export function selectedChainSql() {
  return `start AS (
      SELECT "issueId","workspaceId" FROM agent_runs WHERE id = $1::uuid AND "userId" = $2 AND "workspaceId" IS NOT NULL
    ), ${runChainSql(`r."userId" = $2 AND EXISTS (SELECT 1 FROM start s WHERE r."issueId" IS NOT DISTINCT FROM s."issueId" AND r."workspaceId"=s."workspaceId")`, '$3')},
    selected AS (
      SELECT * FROM assigned WHERE root = (SELECT root FROM assigned WHERE id = $1::uuid)
    )`
}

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

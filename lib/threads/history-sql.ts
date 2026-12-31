import { jsonbSafeUuidSql } from '../primitives/jsonb-predicates'

const ORIGIN = (alias: string) => jsonbSafeUuidSql(`${alias}."questionContinuation"`, 'originRunId')
// Expose indexed equality for a single thread. Edge joins need the null-safe pairwise comparison.
const threadIssue = (source: string) =>
  `(r."issueId"=${source}."issueId" OR (r."issueId" IS NULL AND ${source}."issueId" IS NULL))`
/** Every read model follows the same owner, issue and immutable tenant fence. */
function sameScope(child: string, parent: string, issue = `${parent}."issueId" IS NOT DISTINCT FROM ${child}."issueId"`) {
  return `${parent}."userId" = ${child}."userId" AND ${issue}
    AND ${parent}."workspaceId" = ${child}."workspaceId"`
}

function independentStage(run: string) {
  return `CASE WHEN ${run}."issueId" IS NOT NULL AND ${run}."retryOf" IS NULL
      AND ${run}."continuesRunId" IS NULL AND ${run}."questionContinuation" IS NULL THEN
    CASE ${run}.kind WHEN 'implement' THEN 'execute' WHEN 'acceptance' THEN 'review' END END`
}

// A new role gets a fresh native session. Follow the same task's ordered
// producer attempts as automaticFactoryDispatch. A restarted check follows
// the failed or blocked check on the same candidate.
function stagePredecessor(child: string, stage: string) {
  return `CASE WHEN ${stage} IS NOT NULL THEN (
    SELECT producer."runId" FROM factory_attempts current_attempt
    JOIN factory_tasks task ON task.id=current_attempt."taskId"
      AND task."userId"=${child}."userId" AND task."workspaceId"=${child}."workspaceId" AND task."issueId"=${child}."issueId"
    JOIN LATERAL (
      SELECT earlier.stage,earlier.status,earlier."runId" FROM factory_attempts earlier
      WHERE earlier."taskId"=current_attempt."taskId" AND earlier.position<current_attempt.position
        AND earlier."runId" IS NOT NULL AND (earlier.stage IN ('spec','execute') OR
          (current_attempt.stage='review' AND earlier.stage='review'
            AND earlier."candidateId"=current_attempt."candidateId" AND earlier.status IN ('failed','blocked')))
      ORDER BY earlier.position DESC LIMIT 1
    ) producer ON (current_attempt.stage='execute' AND producer.stage='spec' AND producer.status='passed')
      OR (current_attempt.stage='review' AND producer.stage IN ('execute','review'))
    WHERE current_attempt."runId"=${child}.id AND current_attempt.stage=${stage}
  ) END`
}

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
      SELECT r.id, r.thread_id, r."userId", r."issueId", r."workspaceId", r."createdAt", ${independentStage('r')} AS worker_stage,
        ${ORIGIN('r')} AS origin, r."retryOf", r."continuesRunId"
      FROM agent_runs r WHERE r.kind<>'group_chat' AND (${scope})
    ), runs AS (
      SELECT * FROM scoped_runs WHERE thread_id${threadId ? `=${threadId}` : ' IS NOT NULL'}
    ), edges AS (
      SELECT c.id AS child,p.id AS parent,c.thread_id AS child_thread,p.thread_id AS parent_thread,
        (p."createdAt",p.id) >= (c."createdAt",c.id) AS reversed
      FROM (SELECT c.id,c.thread_id,c."userId",c."issueId",c."workspaceId",c."createdAt",u.parent FROM ${nodes} c CROSS JOIN LATERAL unnest(ARRAY[c.origin,c."retryOf",c."continuesRunId"]) u(parent) WHERE u.parent IS NOT NULL OFFSET 0) c
      JOIN ${nodes} p ON p.id=c.parent AND ${sameScope('c','p')}
      UNION ALL
      SELECT c.id,p.id,c.thread_id,p.thread_id,(p."createdAt",p.id)>=(c."createdAt",c.id)
      FROM runs c JOIN runs p ON p.id=${stagePredecessor('c', 'c.worker_stage')}
        AND p.thread_id=c.thread_id AND ${sameScope('c', 'p')}
    ), cycle_probe AS (
      SELECT child AS start,parent AS node FROM edges WHERE reversed AND child_thread=parent_thread
      UNION
      SELECT p.start,e.parent FROM cycle_probe p JOIN edges e ON e.child=p.node AND e.child_thread=e.parent_thread
    ), bound_roots AS MATERIALIZED (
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
  return `${runChainSql(scope)}, latest AS MATERIALIZED (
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
  return `(${alias}.thread_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_runs parent
    WHERE parent.kind<>'group_chat' AND ${sameScope(alias, 'parent')} AND (
      parent.id IN (${ORIGIN(alias)}, ${alias}."retryOf", ${alias}."continuesRunId")
      OR (parent.thread_id=${alias}.thread_id AND parent.id=${stagePredecessor(alias, independentStage(alias))}))))`
}

/** Shared by chain readers and lifecycle mutations. Uses run ID and owner as $1–$2. */
export function selectedChainSql() {
  return `start AS (
      SELECT "issueId","workspaceId",thread_id FROM agent_runs WHERE id = $1::uuid AND "userId" = $2 AND "workspaceId" IS NOT NULL AND thread_id IS NOT NULL AND kind<>'group_chat'
    ), ${runChainSql(`r."userId" = $2 AND EXISTS (SELECT 1 FROM start s WHERE ${threadIssue('s')} AND r."workspaceId"=s."workspaceId")`,
      '(SELECT thread_id FROM start)')}`
}

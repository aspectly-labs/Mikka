// Backfills first-class `threads` rows and `agent_runs.thread_id` from historical
// Run Chains (`retryOf`, `continuesRunId`, `questionContinuation->>'originRunId'`).
//
// Deterministic and idempotent: runs inside a REPEATABLE READ snapshot so INSERT
// and UPDATE observe the exact same set of runs, detects depth/cycle overflow
// (> RUN_CHAIN_MAX_DEPTH, matching lib/threads/history-sql.ts), sets `threads.updated_at`
// from the latest run in each chain, and links `agent_runs.thread_id` where NULL.

const RUN_CHAIN_MAX_DEPTH = 64
const UUID_RE = `'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`

/**
 * Resolves unbackfilled `agent_runs` rows (with a non-null persisted `workspaceId`,
 * optionally scoped to one `workspaceId` for isolated tests) to their canonical
 * Run Chain root, creates missing `threads` rows, and sets `agent_runs.thread_id`.
 *
 * @param {{ query: (...args: any[]) => Promise<any>, connect: () => Promise<any> }} application
 * @param {{ workspaceId?: string | null }} [options]
 */
export async function backfillRunThreads(application, { workspaceId = null } = {}) {
  const { rows: [ready] } = await application.query(`
    SELECT
      EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'threads')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'agent_runs' AND column_name = 'thread_id')
      AS ready
  `)
  if (!ready?.ready) return { threadsCreated: 0, runsLinked: 0 }

  const origin = alias => `(CASE WHEN ${alias}."questionContinuation"->>'originRunId' ~ ${UUID_RE} THEN (${alias}."questionContinuation"->>'originRunId')::uuid END)`
  const parentCond = (child, parent) => `${parent}.id IN (${origin(child)}, ${child}."retryOf", ${child}."continuesRunId")
    AND ${parent}."userId" = ${child}."userId"
    AND ${parent}."issueId" IS NOT DISTINCT FROM ${child}."issueId"
    AND ${parent}."workspaceId" = ${child}."workspaceId"`

  const scopeClause = workspaceId ? `r."workspaceId" = $2::uuid` : `r."workspaceId" IS NOT NULL`
  const params = workspaceId ? [RUN_CHAIN_MAX_DEPTH, workspaceId] : [RUN_CHAIN_MAX_DEPTH]

  const chainCte = `
    WITH RECURSIVE up AS (
      SELECT
        r.id AS start_id,
        r.id AS node_id,
        r."userId",
        r."issueId",
        r."workspaceId",
        r."createdAt",
        r."finishedAt",
        r."retryOf",
        r."continuesRunId",
        r."questionContinuation",
        0 AS depth
      FROM agent_runs r
      WHERE r.thread_id IS NULL AND ${scopeClause}
      UNION
      SELECT
        u.start_id,
        p.id AS node_id,
        p."userId",
        p."issueId",
        p."workspaceId",
        p."createdAt",
        p."finishedAt",
        p."retryOf",
        p."continuesRunId",
        p."questionContinuation",
        u.depth + 1
      FROM up u
      JOIN agent_runs p ON ${parentCond('u', 'p')}
      WHERE u.depth < $1
    ),
    overflow AS (
      SELECT 1 AS exceeded
      FROM up tail
      JOIN agent_runs p ON ${parentCond('tail', 'p')}
      WHERE tail.depth = $1
      LIMIT 1
    ),
    resolved AS (
      SELECT DISTINCT ON (u.start_id)
        u.start_id AS run_id,
        u.node_id AS root_id
      FROM up u
      ORDER BY u.start_id, u.depth DESC, u."createdAt" ASC, u.node_id ASC
    )`

  const client = await application.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')

    // Abort on depth > 64 or cyclic chains (matching lib/threads/history-sql.ts).
    const { rows: overflowRows } = await client.query(`${chainCte} SELECT exceeded FROM overflow`, params)
    if (overflowRows.length > 0) {
      throw new Error('runChainDepthExceeded')
    }

    const { rows: insertedThreads } = await client.query(`
      ${chainCte},
      chain_activity AS (
        SELECT
          res.root_id,
          MAX(COALESCE(r."finishedAt", r."createdAt")) AS latest_activity_at
        FROM resolved res
        JOIN agent_runs r ON r.id = res.run_id
        GROUP BY res.root_id
      )
      INSERT INTO threads (id, workspace_id, owner_id, kind, bot_id, environment_id, issue_id, title, archived_at, created_at, updated_at)
      SELECT
        COALESCE(root.thread_id, root.id) AS id,
        root."workspaceId" AS workspace_id,
        CASE WHEN u.id IS NOT NULL THEN root."userId" ELSE NULL END AS owner_id,
        'work' AS kind,
        CASE
          WHEN b.id IS NOT NULL
           AND b."workspaceId" = root."workspaceId"
           AND (cb."botId" IS NOT NULL OR b."environmentId" IS NOT NULL)
          THEN b.id
          ELSE NULL
        END AS bot_id,
        CASE
          WHEN b.id IS NOT NULL
           AND b."workspaceId" = root."workspaceId"
           AND cb."botId" IS NULL
           AND b."environmentId" IS NOT NULL
          THEN b."environmentId"
          ELSE NULL
        END AS environment_id,
        CASE
          WHEN i.id IS NOT NULL AND i."workspaceId" = root."workspaceId" THEN i.id
          ELSE NULL
        END AS issue_id,
        root.title AS title,
        root."conversationArchivedAt" AS archived_at,
        root."createdAt" AS created_at,
        GREATEST(COALESCE(root."finishedAt", root."createdAt"), ca.latest_activity_at) AS updated_at
      FROM chain_activity ca
      JOIN agent_runs root ON root.id = ca.root_id
      LEFT JOIN "user" u ON u.id = root."userId"
      LEFT JOIN bots b ON b.id = root."botId"
      LEFT JOIN coordinator_bots cb ON cb."botId" = b.id
      LEFT JOIN issues i ON i.id = root."issueId"
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    `, params)

    const { rowCount: runsLinked } = await client.query(`
      ${chainCte}
      UPDATE agent_runs target
      SET thread_id = COALESCE(root.thread_id, root.id)
      FROM resolved res
      JOIN agent_runs root ON root.id = res.root_id
      WHERE target.id = res.run_id
        AND target.thread_id IS NULL
    `, params)

    await client.query('COMMIT')
    return { threadsCreated: insertedThreads.length, runsLinked: runsLinked ?? 0 }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw new Error('thread-first backfill failed', { cause: error })
  } finally {
    client.release()
  }
}

// Backfills first-class `threads` rows and `agent_runs.thread_id` from historical
// Run Chains (`retryOf`, `continuesRunId`, `questionContinuation->>'originRunId'`).
//
// Deterministic and idempotent: each historical Run Chain creates one `threads` row
// with `id = root_run_id` (`ON CONFLICT (id) DO NOTHING`), and updates only
// `agent_runs` rows where `thread_id IS NULL`. Safe to run repeatedly on deploy.

const RUN_CHAIN_MAX_DEPTH = 64
const UUID_RE = `'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`

/**
 * Resolves every unbackfilled `agent_runs` row (with a non-null persisted `workspaceId`)
 * to its canonical Run Chain root, creates the corresponding `threads` row if absent,
 * and sets `agent_runs.thread_id = root_id`.
 */
export async function backfillRunThreads(application) {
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

  const client = await application.connect()
  try {
    await client.query('BEGIN')

    // Resolve root_id for every run with non-null workspaceId whose thread_id is still NULL.
    // Includes already-linked parents so a new child of an already-backfilled root joins its thread.
    const { rows: insertedThreads } = await client.query(`
      WITH RECURSIVE up AS (
        SELECT
          r.id AS start_id,
          r.id AS node_id,
          r."userId",
          r."issueId",
          r."workspaceId",
          r."createdAt",
          r."retryOf",
          r."continuesRunId",
          r."questionContinuation",
          0 AS depth
        FROM agent_runs r
        WHERE r.thread_id IS NULL AND r."workspaceId" IS NOT NULL
        UNION
        SELECT
          u.start_id,
          p.id AS node_id,
          p."userId",
          p."issueId",
          p."workspaceId",
          p."createdAt",
          p."retryOf",
          p."continuesRunId",
          p."questionContinuation",
          u.depth + 1
        FROM up u
        JOIN agent_runs p ON ${parentCond('u', 'p')}
        WHERE u.depth < $1
      ),
      resolved AS (
        SELECT DISTINCT ON (u.start_id)
          u.start_id AS run_id,
          u.node_id AS root_id
        FROM up u
        ORDER BY u.start_id, u.depth DESC, u."createdAt" ASC, u.node_id ASC
      ),
      roots AS (
        SELECT DISTINCT res.root_id
        FROM resolved res
      )
      INSERT INTO threads (id, workspace_id, owner_id, kind, bot_id, environment_id, issue_id, title, archived_at, created_at, updated_at)
      SELECT
        COALESCE(root.thread_id, root.id) AS id,
        root."workspaceId" AS workspace_id,
        CASE WHEN u.id IS NOT NULL THEN root."userId" ELSE NULL END AS owner_id,
        'work' AS kind,
        CASE
          WHEN b.id IS NOT NULL AND b."workspaceId" = root."workspaceId" THEN b.id
          ELSE NULL
        END AS bot_id,
        CASE
          WHEN b.id IS NOT NULL AND b."workspaceId" = root."workspaceId" AND cb."botId" IS NULL THEN b."environmentId"
          ELSE NULL
        END AS environment_id,
        root."issueId" AS issue_id,
        root.title AS title,
        root."conversationArchivedAt" AS archived_at,
        root."createdAt" AS created_at,
        COALESCE(root."finishedAt", root."createdAt") AS updated_at
      FROM roots rt
      JOIN agent_runs root ON root.id = rt.root_id
      LEFT JOIN "user" u ON u.id = root."userId"
      LEFT JOIN bots b ON b.id = root."botId"
      LEFT JOIN coordinator_bots cb ON cb."botId" = b.id
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    `, [RUN_CHAIN_MAX_DEPTH])

    const { rowCount: runsLinked } = await client.query(`
      WITH RECURSIVE up AS (
        SELECT
          r.id AS start_id,
          r.id AS node_id,
          r."userId",
          r."issueId",
          r."workspaceId",
          r."createdAt",
          r."retryOf",
          r."continuesRunId",
          r."questionContinuation",
          0 AS depth
        FROM agent_runs r
        WHERE r.thread_id IS NULL AND r."workspaceId" IS NOT NULL
        UNION
        SELECT
          u.start_id,
          p.id AS node_id,
          p."userId",
          p."issueId",
          p."workspaceId",
          p."createdAt",
          p."retryOf",
          p."continuesRunId",
          p."questionContinuation",
          u.depth + 1
        FROM up u
        JOIN agent_runs p ON ${parentCond('u', 'p')}
        WHERE u.depth < $1
      ),
      resolved AS (
        SELECT DISTINCT ON (u.start_id)
          u.start_id AS run_id,
          u.node_id AS root_id
        FROM up u
        ORDER BY u.start_id, u.depth DESC, u."createdAt" ASC, u.node_id ASC
      )
      UPDATE agent_runs target
      SET thread_id = COALESCE(root.thread_id, root.id)
      FROM resolved res
      JOIN agent_runs root ON root.id = res.root_id
      WHERE target.id = res.run_id
        AND target.thread_id IS NULL
    `, [RUN_CHAIN_MAX_DEPTH])

    await client.query('COMMIT')
    return { threadsCreated: insertedThreads.length, runsLinked: runsLinked ?? 0 }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw new Error('thread-first backfill failed', { cause: error })
  } finally {
    client.release()
  }
}

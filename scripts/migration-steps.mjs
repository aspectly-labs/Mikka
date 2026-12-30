import { createHash } from 'node:crypto'

// Already merged, single-statement concurrent migrations predate the directive.
// Exact bytes only: never rewrite previously executed SQL or infer mode for future files.
export const LEGACY_CONCURRENT = {
  "20261026013001_issue_search_title_idx.sql": "6998628c74b1d6a9e601e08b627c2b83ba02bf22e6514fd3750e7722c23b77e5",
  "20261026013002_issue_search_recent_idx.sql": "5a1983521da8486d9ad538d4d2fd61b8a40398dff4cc48d276f5ea5f5e9b5b28",
  "20261026013003_issue_search_number_idx.sql": "f91c53d5e410ded8aa777192b243ac2fab4e1e9dee6031ca88cc4ff1ddc058d3"
}

// How migrate.mjs reads one drizzle/*.sql file. Deliberately no SQL lexer: the rules are
// strict enough that plain text checks are safe.
//
// Header = the leading lines that are blank or `--` comments. Directives count only there:
//   -- target: DATABASE_URL       run against the workspace database (default MIKKA_DATABASE_URL)
//   -- migrate: no-transaction    run outside a transaction (CREATE INDEX CONCURRENTLY, ...)
//
// A normal file is sent as one query, which Postgres runs in one implicit transaction.
//
// The file is always executed exactly as written; the comment-stripped text is used only for
// the checks below (stripping is not string-aware, so it must never reach Postgres).
//
// A no-transaction file holds exactly ONE statement and is never split. After stripping
// comments it is rejected if a `;` sits in a comment (count differs after stripping), if it has a second semicolon, any `$` (dollar quoting), or the words
// BEGIN, COMMIT, END or ROLLBACK. Put each CONCURRENTLY index in its own file.
// For CREATE INDEX CONCURRENTLY, migrate.mjs then checks pg_index.indisvalid; a failed build
// leaves an INVALID index (which IF NOT EXISTS would silently skip next time), so an invalid
// index fails the deploy and the file is not recorded. On the next run, before executing such a
// file, an INVALID index of that name is dropped with DROP INDEX CONCURRENTLY and rebuilt.

const DIRECTIVE_TARGET = /^--\s*target:\s*(\w+)\s*$/
const DIRECTIVE_NO_TX = /^--\s*migrate:\s*no-transaction\s*$/

export function headerLines(sql) {
  const lines = []
  for (const line of sql.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '' && !trimmed.startsWith('--')) break
    lines.push(trimmed)
  }
  return lines
}

export function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, '')
}

const IDENT = String.raw`(?:"([^"]+)"|([A-Za-z_][\w]*))`
const CONCURRENT_INDEX = new RegExp(String.raw`^create\s+(?:unique\s+)?index\s+concurrently\s+(?:if\s+not\s+exists\s+)?${IDENT}\s+on\s+(?:only\s+)?(?:${IDENT}\s*\.\s*)?${IDENT}`, 'i')

/** The name Postgres stores: unquoted identifiers fold to lower case, quoted ones are kept. */
export function indexName(match, at = 1) {
  return match[at] !== undefined ? match[at] : match[at + 1].toLowerCase()
}

/** The table an index is built on: { schema (null = current_schema()), table }. */
export function indexTable(match) {
  return { schema: match[3] !== undefined || match[4] !== undefined ? indexName(match, 3) : null, table: indexName(match, 5) }
}

/**
 * Reads one migration file. Returns { target, noTransaction, sql, concurrentIndex } or throws
 * with a message naming the file.
 */
export function planMigration(name, sql) {
  const header = headerLines(sql)
  const targetLine = header.map(line => DIRECTIVE_TARGET.exec(line)).find(Boolean)
  const target = targetLine?.[1] ?? 'MIKKA_DATABASE_URL'
  const legacy = LEGACY_CONCURRENT[name] === createHash('sha256').update(sql).digest('hex')
  const noTransaction = legacy || header.some(line => DIRECTIVE_NO_TX.test(line))
  const body = stripComments(sql).trim()
  if (!body) throw new Error(`migrate: ${name} has no statements`)
  if (!noTransaction) {
    if (/\bconcurrently\b/i.test(body)) throw new Error(`migrate: ${name} uses CONCURRENTLY; put it alone in a file marked "-- migrate: no-transaction"`)
    return { target, noTransaction, sql, concurrentIndex: null, concurrentIndexTable: null }
  }
  // Comments may hide a `;` (e.g. `-- a; b`), and a `;` inside a string literal may follow
  // `--` and be stripped with it. Require the count to survive stripping, so nothing the
  // checks below cannot see reaches Postgres.
  const semicolons = (text) => (text.match(/;/g) ?? []).length
  if (!legacy && semicolons(sql) !== semicolons(body)) throw new Error(`migrate: ${name} is no-transaction and has a ; inside a comment; remove it`)
  const statement = body.replace(/;\s*$/, '').trim()
  if (statement.includes(';')) throw new Error(`migrate: ${name} is no-transaction and must contain exactly one statement`)
  if (statement.includes('$')) throw new Error(`migrate: ${name} is no-transaction and cannot use $ quoting`)
  const word = /\b(begin|commit|end|rollback)\b/i.exec(statement)
  if (word) throw new Error(`migrate: ${name} is no-transaction and cannot contain ${word[1].toUpperCase()}`)
  const concurrent = /\bconcurrently\b/i.test(statement)
  const index = CONCURRENT_INDEX.exec(statement)
  if (concurrent && !index) throw new Error(`migrate: ${name}: only CREATE [UNIQUE] INDEX CONCURRENTLY <name> ON ... is supported`)
  return { target, noTransaction, sql, concurrentIndex: index ? indexName(index) : null, concurrentIndexTable: index ? indexTable(index) : null }
}

/** Throws unless the index exists and is valid. `query` is pg's client.query. */
export async function assertIndexValid(query, name, file) {
  const { rows } = await query('select i.indisvalid from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = $1 and pg_catalog.pg_table_is_visible(c.oid)', [name])
  if (rows.length === 0) throw new Error(`migrate: ${file}: index ${name} was not created`)
  if (rows.length !== 1 || !rows[0].indisvalid) throw new Error(`migrate: ${file}: index ${name} is INVALID (a concurrent build failed). Run "DROP INDEX CONCURRENTLY IF EXISTS ${name};" and deploy again. The migration was not recorded.`)
}

/**
 * Drops `name` only when it exists, is INVALID (pg_index.indisvalid = false) AND belongs to the file's
 * own table: the index's table must be `on.table` in `on.schema` (or current_schema() when the file
 * does not qualify it), with the index in that same schema. A valid index, or an INVALID index of the
 * same name on any other table or schema, is never touched. The drop is schema-qualified.
 */
export async function dropInvalidIndex(query, name, file, log = console.error, on) {
  if (!on?.table) return false
  const { rows } = await query(`select i.indisvalid, n.nspname from pg_index i
    join pg_class c on c.oid = i.indexrelid join pg_class r on r.oid = i.indrelid join pg_namespace n on n.oid = r.relnamespace
    where c.relname = $1 and c.relnamespace = r.relnamespace and r.relname = $2 and n.nspname = coalesce($3, current_schema())`, [name, on.table, on.schema ?? null])
  if (rows.length !== 1 || rows[0].indisvalid) return false
  const quote = (id) => `"${id.replace(/"/g, '""')}"`
  log(`migrate: ${file}: index ${name} on ${rows[0].nspname}.${on.table} is INVALID from a failed concurrent build; dropping and rebuilding`)
  await query(`DROP INDEX CONCURRENTLY IF EXISTS ${quote(rows[0].nspname)}.${quote(name)}`)
  return true
}

/**
 * Runs one planned file on `client` and records it in schema_migrations. For a concurrent
 * index the result is checked after execution; an INVALID index throws and nothing is recorded.
 */
export async function applyMigration(client, name, plan, log = console.error) {
  const query = (text, values) => client.query(text, values)
  // A previous concurrent build of this unrecorded file left an INVALID index: IF NOT EXISTS
  // would skip it, so drop it (concurrently, outside any transaction) and build again.
  if (plan.concurrentIndex) await dropInvalidIndex(query, plan.concurrentIndex, name, log, plan.concurrentIndexTable)
  try {
    await client.query(plan.sql)
  } catch (error) {
    // A failed concurrent build leaves an INVALID index behind; say how to clear it.
    if (plan.concurrentIndex) await assertIndexValid(query, plan.concurrentIndex, name).catch((hint) => log(hint.message))
    throw error
  }
  // Post-execution check: IF NOT EXISTS succeeds silently over an existing INVALID index.
  if (plan.concurrentIndex) await assertIndexValid(query, plan.concurrentIndex, name)
  await client.query('insert into schema_migrations (name) values ($1)', [name])
}

// The environment-scope migration runs on two connections (migrate.mjs). The workspace
// transaction takes ACCESS EXCLUSIVE on workspace_environments; the ACL transaction holds
// FOR SHARE on shared Project ACL rows until the workspace one commits. Both use the budget the
// SQL files use: a lock wait gives up after 5s and a statement after 60s. The ACL connection is
// idle for the whole workspace migration (13 statements), so its idle bound covers 13 x 60s.
export const ENVIRONMENT_SCOPE_LIMITS = Object.freeze({
  migration: Object.freeze({ lock_timeout: '5s', statement_timeout: '60s' }),
  acl: Object.freeze({ lock_timeout: '5s', idle_in_transaction_session_timeout: '15min' }),
})

/** SET LOCAL each limit inside `client`'s open transaction; COMMIT or ROLLBACK ends them. */
export async function setLocalLimits(client, limits) {
  await client.query(Object.entries(limits).map(([name, value]) => `SET LOCAL ${name} = '${value}'`).join('; '))
}

// Match planWorkspaceMemberships' lock order. The second READ COMMITTED
// statement sees guards committed while waiting for the workspace rows.
// The result maps each unguarded workspace ID to whether it is missing.
export async function lockUnguardedWorkspaces(client, workspaceIds, skipLocked = false) {
  const ids = [...new Set(workspaceIds)]
  const { rows: locked } = await client.query(`
    SELECT id FROM mikka_workspaces WHERE id = ANY($1::uuid[])
    ORDER BY id FOR SHARE${skipLocked ? ' SKIP LOCKED' : ''}
  `, [ids])
  // Check existence separately so a skipped lock can never count as a missing workspace.
  const { rows } = await client.query(`
    SELECT candidate.id, w.id IS NULL AS missing
    FROM unnest($1::uuid[]) candidate(id)
    LEFT JOIN mikka_workspaces w ON w.id = candidate.id
    WHERE (w.id IS NULL OR w.id = ANY($2::uuid[]))
      AND NOT EXISTS (SELECT 1 FROM account_deletion_workspace_guards g WHERE g."workspaceId" = candidate.id)
  `, [ids, locked.map(row => row.id)])
  return new Map(rows.map(row => [row.id, row.missing]))
}

// Backfills first-class `threads` rows and `agent_runs.thread_id` from historical
// Run Chains (`retryOf`, `continuesRunId`, `questionContinuation->>'originRunId'`).
//
// Resolve each chain once. Thread creation and staging the exact Run links
// share one statement snapshot. A cycle or depth overflow (> RUN_CHAIN_MAX_DEPTH,
// matching lib/threads/history-sql.ts) prevents both writes.

const RUN_CHAIN_MAX_DEPTH = 64
const UUID_RE = `'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`

async function standaloneVersions(client, workspaceClient, bots) {
  const workspaceIds = Array.from(bots.values(), bot => bot.workspaceId)
  const unguarded = await lockUnguardedWorkspaces(workspaceClient ?? client, workspaceIds, !workspaceClient)
  const eligible = []
  for (const [id, bot] of bots) {
    if (unguarded.get(bot.workspaceId) === bot.workspaceMissing) eligible.push(id)
  }
  if (!eligible.length) return {}
  // A concurrent first binding wins. Hold the remaining unbound rows through COMMIT.
  const { rows } = await client.query(`
    SELECT id FROM bots WHERE id = ANY($1::uuid[]) AND "environmentId" IS NULL
    ORDER BY id FOR SHARE SKIP LOCKED
  `, [eligible])
  return Object.fromEntries(rows.map(({ id }) => [id, bots.get(id).rowVersion]))
}

/**
 * Resolves unbackfilled `agent_runs` rows (with a non-null persisted `workspaceId`,
 * optionally scoped to one `workspaceId` for isolated tests) to their canonical
 * Run Chain root, creates missing `threads` rows, and sets `agent_runs.thread_id`.
 *
 * @param {{ query: (...args: any[]) => Promise<any>, connect: () => Promise<any> }} application
 * @param {{ workspaceId?: string | null, workspace?: { connect: () => Promise<any> },
 *   standaloneBots?: Map<string, { workspaceId: string, workspaceMissing: boolean, rowVersion: string }> }} [options]
 */
export async function backfillRunThreads(application, { workspaceId = null, workspace = application, standaloneBots = new Map() } = {}) {
  const { rows: [ready] } = await application.query(`
    SELECT
      EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'threads')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'agent_runs' AND column_name = 'thread_id')
      AS ready
  `)
  if (!ready?.ready) return { threadsCreated: 0, runsLinked: 0 }

  const origin = alias => `(CASE WHEN ${alias}."questionContinuation"->>'originRunId' ~ ${UUID_RE} THEN (${alias}."questionContinuation"->>'originRunId')::uuid END)`
  const parentCond = (child, parent) => `${parent}.id IN (${origin(child)}, ${child}."retryOf", ${child}."continuesRunId")
    AND ${parent}.kind <> 'group_chat'
    AND ${parent}."userId" = ${child}."userId"
    AND ${parent}."issueId" IS NOT DISTINCT FROM ${child}."issueId"
    AND ${parent}."workspaceId" = ${child}."workspaceId"`

  const scopeClause = workspaceId ? `r."workspaceId" = $2::uuid` : `r."workspaceId" IS NOT NULL`
  const params = [RUN_CHAIN_MAX_DEPTH, ...(workspaceId ? [workspaceId] : [])]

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
      WHERE r.thread_id IS NULL AND r.kind <> 'group_chat' AND ${scopeClause}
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
    roots AS (
      SELECT DISTINCT ON (u.start_id)
        u.start_id AS run_id,
        u.node_id AS root_id
      FROM up u
      ORDER BY u.start_id, u.depth DESC, u."createdAt" ASC, u.node_id ASC
    ),
    -- A Bot can be inserted behind the cursor, edited or frozen after the scan.
    -- Thread Environments are immutable. Defer the whole chain unless this Bot
    -- version qualified for standalone fallback and its owner is still unguarded.
    resolved AS (
      SELECT run_id, root_id FROM roots
      WHERE NOT EXISTS (SELECT 1 FROM overflow) AND NOT EXISTS (
        SELECT 1 FROM agent_runs root
        JOIN bots b ON b.id = root."botId" AND b."workspaceId" = root."workspaceId"
        WHERE root.id = roots.root_id AND root.thread_id IS NULL
          AND b."environmentId" IS NULL
          AND (($${params.length + 1}::jsonb ->> b.id::text) IS DISTINCT FROM b.xmin::text
            OR EXISTS (SELECT 1 FROM account_deletion_guards g WHERE g."subjectId" = b."ownerId"))
      )
    )`

  const client = await application.connect()
  let workspaceClient
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
    if (standaloneBots.size) {
      // Acquire the locks before reading guards so any wait precedes the chain snapshot.
      await client.query(`
        SELECT pg_advisory_xact_lock_shared(hashtextextended('mikka-account-write:' || owner_id, 0))
        FROM (
          SELECT DISTINCT "ownerId" AS owner_id FROM bots
          WHERE id = ANY($1::uuid[]) AND "ownerId" IS NOT NULL ORDER BY owner_id
        ) owners
      `, [[...standaloneBots.keys()]])
      if (workspace !== application) {
        workspaceClient = await workspace.connect()
        await workspaceClient.query('BEGIN ISOLATION LEVEL READ COMMITTED')
      }
    }
    params.push(standaloneBots.size ? await standaloneVersions(client, workspaceClient, standaloneBots) : {})

    await client.query('CREATE TEMP TABLE backfill_links (run_id uuid, thread_id uuid, run_xmin xid) ON COMMIT DROP')
    const { rows: [result] } = await client.query(`
      ${chainCte},
      chain_activity AS (
        SELECT
          res.root_id,
          MAX(COALESCE(r."finishedAt", r."createdAt")) AS latest_activity_at
        FROM resolved res
        JOIN agent_runs r ON r.id = res.run_id
        GROUP BY res.root_id
      ),
      inserted AS (
        INSERT INTO threads (id, workspace_id, owner_id, kind, bot_id, environment_id, issue_id, title, archived_at, created_at, updated_at)
        SELECT
          COALESCE(root.thread_id, root.id) AS id,
          root."workspaceId" AS workspace_id,
          CASE WHEN u.id IS NOT NULL THEN root."userId" ELSE NULL END AS owner_id,
          'work' AS kind,
          b.id AS bot_id,
          b."environmentId" AS environment_id,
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
          AND b."workspaceId" = root."workspaceId" AND b."environmentId" IS NOT NULL
        LEFT JOIN issues i ON i.id = root."issueId"
        ON CONFLICT (id) DO NOTHING
        RETURNING id
      ),
      staged AS (
        INSERT INTO pg_temp.backfill_links (run_id, thread_id, run_xmin)
        SELECT res.run_id, COALESCE(root.thread_id, root.id), r.xmin
        FROM resolved res
        JOIN agent_runs r ON r.id = res.run_id
        JOIN agent_runs root ON root.id = res.root_id
        RETURNING run_id
      )
      SELECT EXISTS (SELECT 1 FROM overflow) AS exceeded,
             (SELECT count(*)::int FROM inserted) AS created,
             (SELECT count(*)::int FROM staged) AS planned
    `, params)
    if (result.exceeded) throw new Error('runChainDepthExceeded')

    // The BEFORE trigger on agent_runs must be able to see the new Threads.
    const { rowCount: runsLinked } = await client.query(`
      UPDATE agent_runs target
      SET thread_id = links.thread_id
      FROM pg_temp.backfill_links links
      WHERE target.id = links.run_id
        AND target.thread_id IS NULL
        AND target.xmin = links.run_xmin
    `)
    // Roll back the new Threads if a staged Run was modified, deleted, or linked concurrently.
    if (runsLinked !== result.planned) throw new Error('runThreadLinkCountMismatch')

    await client.query('COMMIT')
    if (workspaceClient) await workspaceClient.query('COMMIT')
    return { threadsCreated: result.created, runsLinked }
  } catch (error) {
    await Promise.allSettled([client.query('ROLLBACK'), workspaceClient?.query('ROLLBACK')])
    throw new Error('thread-first backfill failed', { cause: error })
  } finally {
    client.release()
    workspaceClient?.release()
  }
}

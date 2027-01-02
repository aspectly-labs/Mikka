import { sql } from 'drizzle-orm'
import { agentRuns, bots, factoryThreadTurns, runMessages, threads, type ThreadKind } from '../db/schema'
import { threadRepositories } from '../project-resources/contracts'
import type { ThreadQueryable } from '../threads/read'
import { pgStatement } from './pg-statement'
import { threadParentVisible } from './thread-bindings'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ThreadActor = { ownerId: string; workspaceId: string }

export type ThreadTimelineAnchor =
  | { kind: 'foreman_turn'; attemptId: string }
  | { kind: 'worker_message'; messageId: string }
  | { kind: 'worker_run'; runId: string }

export type ThreadTimelineSource = 'foreman_message' | 'foreman_response' | 'worker_prompt' | 'worker_message' | 'worker_reply'

type AuthorizedThreadScopeRow = {
  threadId: string; ownerId: string; workspaceId: string; botId: string
  environmentId: string | null; issueId: string | null; kind: ThreadKind; title: string | null
  latestAttemptId: string | null; latestOutcome: string | null; latestTurnRepositoryKey: string | null
  latestRunId: string | null; latestRunStatus: string | null; latestRunRepositoryKey: string | null
}

type TimelineScope = Pick<AuthorizedThreadScopeRow, 'threadId' | 'ownerId' | 'workspaceId' | 'botId' | 'environmentId' | 'issueId'>

type RawTimelineRow = {
  id: string; source: ThreadTimelineSource; role: 'user' | 'assistant' | 'system'; text: string
  createdAt: Date; attemptId: string | null; runId: string | null; messageId: string | null
}

type AnchorCutoff = { anchorAt: string; sortRank: number; entryId: string }

function foremanTurnScope(scope: TimelineScope) {
  return sql`f.thread_id = ${scope.threadId} AND f.owner_id = ${scope.ownerId} AND f.workspace_id = ${scope.workspaceId}
    AND f.bot_id = ${scope.botId} AND f.environment_id IS NOT DISTINCT FROM ${scope.environmentId}::uuid`
}

function liveRunScope(scope: TimelineScope) {
  return sql`r.thread_id = ${scope.threadId} AND r."userId" = ${scope.ownerId} AND r."workspaceId" = ${scope.workspaceId}
    AND r."issueId" IS NOT DISTINCT FROM ${scope.issueId}::uuid
    AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL AND r.kind <> 'group_chat'`
}

const extractedPromptSql = sql`CASE WHEN r."promptTaskLength" > 0
  THEN substring(r.prompt FROM coalesce(r."promptTaskStart", 0) + 1 FOR r."promptTaskLength")
  ELSE r.prompt END`

const workerReplyTextSql = sql`coalesce(nullif(trim(r.report->>'summary'), ''), nullif(trim(r."lastReply"), ''))`

const workerReplyAtSql = sql`greatest(r."createdAt", coalesce(r."finishedAt", r."lastReplyAt", r."updatedAt", r."createdAt"))`

const turnRepoKeySql = (alias: string) =>
  sql`coalesce(nullif(${sql.raw(alias)}.settings->>'repositoryKey', ''), nullif(${sql.raw(alias)}.settings#>>'{automation,repositoryKey}', ''))`

const runRepoKeySql = (alias: string) =>
  sql`nullif(${sql.raw(alias)}."agentDefinition"#>>'{projectExecution,repositoryKey}', '')`

const turnOnThreadSql = (alias: string) => {
  const a = sql.raw(alias)
  return sql`${a}.thread_id = t.id AND ${a}.owner_id = t.owner_id AND ${a}.workspace_id = t.workspace_id
    AND ${a}.bot_id = t.bot_id AND ${a}.environment_id IS NOT DISTINCT FROM t.environment_id`
}

const liveRunOnThreadSql = (alias: string) => {
  const a = sql.raw(alias)
  return sql`${a}.thread_id = t.id AND ${a}."userId" = t.owner_id AND ${a}."workspaceId" = t.workspace_id
    AND ${a}."issueId" IS NOT DISTINCT FROM t.issue_id
    AND ${a}."deletedAt" IS NULL AND ${a}."threadReplacedBy" IS NULL AND ${a}.kind <> 'group_chat'`
}

/** Single authorized scope read enforcing tenant, active Bot, parent visibility, and deletion boundaries. */
export async function readAuthorizedThreadScopeRow(
  client: ThreadQueryable,
  actor: ThreadActor,
  threadId: string,
): Promise<AuthorizedThreadScopeRow | null> {
  if (!UUID.test(threadId) || !UUID.test(actor.workspaceId)) return null
  const [text, params] = pgStatement(sql`
    SELECT t.id AS "threadId", t.owner_id AS "ownerId", t.workspace_id AS "workspaceId",
      t.bot_id AS "botId", t.environment_id AS "environmentId", t.issue_id AS "issueId", t.kind, t.title,
      turn.attempt_id AS "latestAttemptId", turn.outcome AS "latestOutcome",
      coalesce(turn.repo_key, (
        SELECT ${turnRepoKeySql('f2')} FROM ${factoryThreadTurns} f2
        WHERE ${turnOnThreadSql('f2')} AND ${turnRepoKeySql('f2')} IS NOT NULL
        ORDER BY f2.created_at DESC, f2.attempt_id DESC LIMIT 1
      )) AS "latestTurnRepositoryKey",
      run.id AS "latestRunId", run.status AS "latestRunStatus",
      coalesce(run.repo_key, (
        SELECT ${runRepoKeySql('r2')} FROM ${agentRuns} r2
        WHERE ${liveRunOnThreadSql('r2')} AND ${runRepoKeySql('r2')} IS NOT NULL
        ORDER BY r2."createdAt" DESC, r2.id DESC LIMIT 1
      )) AS "latestRunRepositoryKey"
    FROM ${threads} t
    JOIN ${bots} b ON b.id = t.bot_id AND b."ownerId" = t.owner_id AND b."workspaceId" = t.workspace_id
      AND b."archivedAt" IS NULL AND b."environmentId" IS NOT DISTINCT FROM t.environment_id
    LEFT JOIN LATERAL (
      SELECT f.attempt_id, f.outcome, ${turnRepoKeySql('f')} AS repo_key FROM ${factoryThreadTurns} f
      WHERE ${turnOnThreadSql('f')} ORDER BY f.created_at DESC, f.attempt_id DESC LIMIT 1
    ) turn ON true
    LEFT JOIN LATERAL (
      SELECT r.id, r.status, ${runRepoKeySql('r')} AS repo_key FROM ${agentRuns} r
      WHERE ${liveRunOnThreadSql('r')} ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1
    ) run ON true
    WHERE t.id = ${threadId.toLowerCase()} AND t.owner_id = ${actor.ownerId} AND t.workspace_id = ${actor.workspaceId.toLowerCase()}
      AND t.archived_at IS NULL AND ${threadParentVisible(actor.ownerId, actor.workspaceId.toLowerCase(), sql`t.issue_id`)}
      AND (run.id IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM ${agentRuns} dead
        WHERE dead.thread_id = t.id AND dead."userId" = t.owner_id AND dead."workspaceId" = t.workspace_id
          AND dead."issueId" IS NOT DISTINCT FROM t.issue_id AND dead.kind <> 'group_chat'
          AND (dead."deletedAt" IS NOT NULL OR dead."threadReplacedBy" IS NOT NULL)
      ))`)
  const { rows: [row] } = await client.query(text, params)
  return (row as AuthorizedThreadScopeRow | undefined) ?? null
}

async function resolveTimelineAnchor(
  client: ThreadQueryable,
  scope: TimelineScope,
  anchor: ThreadTimelineAnchor,
): Promise<AnchorCutoff | null> {
  if (anchor.kind === 'foreman_turn') {
    if (!UUID.test(anchor.attemptId)) return null
    const [text, params] = pgStatement(sql`
      SELECT
        CASE WHEN nullif(trim(f.response), '') IS NOT NULL
          THEN greatest(f.created_at, coalesce(f.finished_at, f.created_at))::text
          ELSE f.created_at::text END AS "anchorAt",
        CASE WHEN nullif(trim(f.response), '') IS NOT NULL THEN 2 ELSE 1 END AS "sortRank",
        f.attempt_id AS "entryId"
      FROM ${factoryThreadTurns} f
      WHERE f.attempt_id = ${anchor.attemptId.toLowerCase()} AND ${foremanTurnScope(scope)}`)
    const { rows: [row] } = await client.query(text, params)
    return (row as AnchorCutoff | undefined) ?? null
  }
  if (anchor.kind === 'worker_message') {
    if (!UUID.test(anchor.messageId)) return null
    const [text, params] = pgStatement(sql`
      SELECT m."createdAt"::text AS "anchorAt", 4 AS "sortRank", m.id AS "entryId"
      FROM ${runMessages} m
      JOIN ${agentRuns} r ON r.id = m."runId" AND ${liveRunScope(scope)}
      WHERE m.id = ${anchor.messageId.toLowerCase()} AND m."userId" = ${scope.ownerId}`)
    const { rows: [row] } = await client.query(text, params)
    return (row as AnchorCutoff | undefined) ?? null
  }
  if (!UUID.test(anchor.runId)) return null
  const [text, params] = pgStatement(sql`
    SELECT
      coalesce(latest.created_at, r."createdAt")::text AS "anchorAt",
      coalesce(latest.sort_rank, 5) AS "sortRank",
      coalesce(latest.entry_id, r.id) AS "entryId"
    FROM ${agentRuns} r
    LEFT JOIN LATERAL (
      SELECT created_at, sort_rank, entry_id FROM (
        SELECT r."createdAt" AS created_at, 3 AS sort_rank, r.id AS entry_id
        WHERE length(trim(${extractedPromptSql})) > 0
        UNION ALL
        SELECT m."createdAt", 4, m.id
        FROM ${runMessages} m
        WHERE m."runId" = r.id AND m."userId" = r."userId" AND length(trim(m.text)) > 0
        UNION ALL
        SELECT ${workerReplyAtSql}, 5, r.id
        WHERE ${workerReplyTextSql} IS NOT NULL
      ) items
      ORDER BY created_at DESC, sort_rank DESC, entry_id DESC
      LIMIT 1
    ) latest ON true
    WHERE r.id = ${anchor.runId.toLowerCase()} AND ${liveRunScope(scope)}`)
  const { rows: [row] } = await client.query(text, params)
  return (row as AnchorCutoff | undefined) ?? null
}

/** Read chronologically ordered Foreman turns and Worker run/message rows up to an optional anchor. */
export async function readThreadTimelineSlice(
  client: ThreadQueryable,
  scope: TimelineScope,
  options: { anchor?: ThreadTimelineAnchor; limit: number },
): Promise<{ entries: RawTimelineRow[]; truncated: boolean } | null> {
  const cutoff = options.anchor ? await resolveTimelineAnchor(client, scope, options.anchor) : null
  if (options.anchor && !cutoff) return null
  const anchorMessageId = options.anchor?.kind === 'worker_message' ? options.anchor.messageId.toLowerCase() : null
  const limit = Math.max(1, Math.trunc(options.limit))
  const [text, params] = pgStatement(sql`
    WITH timeline AS (
      SELECT f.attempt_id AS id, 'foreman_message'::text AS source, 'user'::text AS role,
        f.message AS text, f.created_at, 1 AS sort_rank,
        f.attempt_id, NULL::uuid AS run_id, NULL::uuid AS message_id
      FROM ${factoryThreadTurns} f
      WHERE ${foremanTurnScope(scope)} AND length(trim(f.message)) > 0
      UNION ALL
      SELECT f.attempt_id AS id, 'foreman_response'::text AS source, 'assistant'::text AS role,
        f.response AS text, greatest(f.created_at, coalesce(f.finished_at, f.created_at)), 2 AS sort_rank,
        f.attempt_id, NULL::uuid AS run_id, NULL::uuid AS message_id
      FROM ${factoryThreadTurns} f
      WHERE ${foremanTurnScope(scope)} AND nullif(trim(f.response), '') IS NOT NULL
      UNION ALL
      SELECT r.id, 'worker_prompt'::text, 'user'::text,
        ${extractedPromptSql}, r."createdAt", 3,
        NULL::uuid, r.id, NULL::uuid
      FROM ${agentRuns} r
      WHERE ${liveRunScope(scope)} AND length(trim(${extractedPromptSql})) > 0
      UNION ALL
      SELECT m.id, 'worker_message'::text, CASE WHEN m.origin = 'owner' THEN 'user' ELSE 'system' END,
        m.text, m."createdAt", 4,
        NULL::uuid, r.id, m.id
      FROM ${runMessages} m
      JOIN ${agentRuns} r ON r.id = m."runId" AND ${liveRunScope(scope)}
      WHERE m."userId" = ${scope.ownerId}
        AND (length(trim(m.text)) > 0 OR m.id = ${anchorMessageId}::uuid)
      UNION ALL
      SELECT r.id, 'worker_reply'::text, 'assistant'::text,
        ${workerReplyTextSql}, ${workerReplyAtSql}, 5,
        NULL::uuid, r.id, NULL::uuid
      FROM ${agentRuns} r
      WHERE ${liveRunScope(scope)} AND ${workerReplyTextSql} IS NOT NULL
    ),
    bounded AS (
      SELECT * FROM timeline
      ${cutoff ? sql`WHERE (created_at, sort_rank, id) <= (${cutoff.anchorAt}::timestamptz, ${cutoff.sortRank}::int, ${cutoff.entryId}::uuid)` : sql``}
      ORDER BY created_at DESC, sort_rank DESC, id DESC
      LIMIT ${limit + 1}
    )
    SELECT id, source, role, text, created_at AS "createdAt",
      attempt_id AS "attemptId", run_id AS "runId", message_id AS "messageId"
    FROM bounded
    ORDER BY created_at ASC, sort_rank ASC, id ASC`)
  const { rows } = await client.query(text, params)
  const raw = rows as RawTimelineRow[]
  const truncated = raw.length > limit
  return { entries: truncated ? raw.slice(raw.length - limit) : raw, truncated }
}

/** Read the latest persisted multi-repository bindings (key + baseBranch) from factory_thread_turns for an authorized Thread. */
export async function readLatestThreadRepositoryBindings(
  client: ThreadQueryable,
  scope: TimelineScope,
) {
  const [text, params] = pgStatement(sql`
    SELECT f.settings->'repositories' AS repositories
    FROM ${factoryThreadTurns} f
    WHERE ${foremanTurnScope(scope)}
      AND jsonb_typeof(f.settings->'repositories') = 'array'
      AND jsonb_array_length(f.settings->'repositories') > 0
    ORDER BY f.created_at DESC, f.attempt_id DESC
    LIMIT 1`)
  const { rows: [row] } = await client.query(text, params)
  const raw = (row as { repositories?: unknown } | undefined)?.repositories
  const parsed = threadRepositories.safeParse(raw)
  return parsed.success ? parsed.data : []
}

/** Read the latest persisted multi-repository set from factory_thread_turns for an authorized Thread. */
export async function readLatestThreadRepositories(
  client: ThreadQueryable,
  scope: TimelineScope,
): Promise<string[]> {
  return [...new Set((await readLatestThreadRepositoryBindings(client, scope)).map(repo => repo.key))]
}

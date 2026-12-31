import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, bots, factoryAttempts, factoryTasks, threads } from '../db/schema'
import { activeFactoryQuestion, factoryCandidateEvidence, factoryCompletionFacts, factorySourceAllowed, FACTORY_HANDOFF_STAGES } from '../factory/public-flow'
import { directEvidenceSql, standaloneReceipt } from '../factory/direct-turn-sql'
import { answeredFactoryQuestion, issueFactoryTurn } from '../factory/issue-subject-sql'
import { runAwaitingApproval, runDeviceOffline } from '../task-state-query'
import { workThreadTitle } from '../tenant-data/work-thread-state'
import { standaloneRunBinding } from '../tenant-data/thread-bindings'
import { answered, answeredQuestions, foremanQuestions } from './foreman'
import { latestThreadRunsSql } from '../threads/history-sql'
import { threadNameHead } from '../run-bot-name'
import { runFailureBrief } from '../run-failure-projection'
import { OPEN_TASK_PR_STATES, TASK_REVIEW_STATUS } from '../task-state'
import type { Pool, PoolClient } from 'pg'
import { randomUUID } from 'node:crypto'
import { InboxError, isInboxId, type InboxCommand, type InboxSource, type InboxPage, type InboxEntry } from './contract'
import { needsYouKindOf, projectInboxWorkStatus, type WorkFactoryEvidence } from '../work-attention'

// Same parameter-free DB facts as the Task presentation reader, with the
// physical agent_runs table left unaliased for its correlated subqueries.
const dialect = new PgDialect()
const approvalFact = dialect.sqlToQuery(sql`${runAwaitingApproval}`.inlineParams()).sql
const failureFact = dialect.sqlToQuery(sql`${runFailureBrief}`.inlineParams()).sql

const offlineFact = dialect.sqlToQuery(sql`${runDeviceOffline}`.inlineParams()).sql
const titleFact = dialect.sqlToQuery(sql`${threadNameHead}`.inlineParams()).sql

// Both linked tasks and standalone conversations read the same closed run facts.
// Keep the order in sync with taskStateOf, including quota before approval.
const runAttention = `CASE
  WHEN r."threadReplacedBy" IS NOT NULL THEN NULL
  WHEN r.offline OR r."stopReason"='device_lost' THEN 'offline'
  WHEN r."pauseReason"='quota_exhausted' OR r."stopReason"='quota_exhausted'
    OR r.failure->>'category'='quota' OR r.failure->>'code'='run_quota_exceeded'
    OR (r.status='paused' AND r."pauseReason" IS DISTINCT FROM 'human_control') THEN 'quota'
  WHEN r.failure->>'category' IN ('api_key','access_denied','subscription') THEN r.failure->>'category'
  WHEN r.outcome='blocked' THEN 'blocked'
  WHEN r."awaitingApproval" OR (r.status='paused' AND r."pauseReason"='human_control') THEN 'confirm'
  WHEN r.status='waiting_input' THEN 'needsReply'
  WHEN r.status IN ('queued','preparing','running','finishing') THEN NULL
  WHEN r.outcome='needs_input' THEN 'needsReply'
  WHEN r.status IN ('failed','timed_out') OR r.outcome='failed' THEN 'failed'
  ELSE NULL END`
// An unjudged succeeded run reads done so the badge and the listed rows agree while the judge catches up (#1863).
const runFacts = `id,"userId",thread_id,"botId",status,coalesce(outcome,CASE WHEN status='succeeded' THEN 'done' END) AS outcome,"pauseReason","stopReason","threadReplacedBy",
  (${offlineFact}) AS offline, (${approvalFact}) AS "awaitingApproval", (${failureFact}) AS failure`

const inboxFactoryLateralSql = `LEFT JOIN LATERAL (
        SELECT t.id,t."botId",coalesce(turn.id,subject.id) AS "runId",t.revision,t.stage,t.status,t.route,t."candidateId",(${factorySourceAllowed}) AS allowed,
               ${factoryCompletionFacts},
               (proof.merged OR proof.accepted OR
                 (t.stage='execute' AND t.status='passed' AND t.route @> '{"outcome":"answer"}')) AS completed,
               fa."createdAt" AS "attemptCreatedAt",fa."finishedAt" AS "attemptFinishedAt"
        FROM factory_tasks t
        LEFT JOIN factory_attempts fa ON fa.id=t."attemptId" AND fa."taskId"=t.id
        ${factoryCandidateEvidence}
        ${issueFactoryTurn}
        WHERE t."issueId"=i.id AND t."userId"=$1 AND t."workspaceId"=i."workspaceId"
        ORDER BY t."updatedAt" DESC,t.id DESC LIMIT 1
      ) factory ON true`

const inboxFactoryMetaSql = `CASE WHEN factory.allowed THEN jsonb_build_object(
          'stage',factory.stage,'status',factory.status,'route',factory.route,
          'merged',factory.merged,'mergeIssue',factory."mergeIssue",'accepted',factory.accepted,'questionSince',questions."questionSince",
          'createdAt',factory."attemptCreatedAt",'finishedAt',factory."attemptFinishedAt"
        ) END`

export type Scope = { personal: boolean }
export type InboxReader = Parameters<typeof import('../task-workspace').withTaskWorkspace>[0]
export type Guard = <T>(reader: InboxReader, workspaceId: string, work: (scope: Scope) => Promise<T>) => Promise<T>
export type Changed = (userId: string, workspaceId: string) => Promise<void>
type SourceRow = InboxSource & {
  threadTitle?: string | null
  snoozedUntil: Date | null; dismissalId: string | null; occurredAt: Date
  threadId: string | null; botId: string | null; factoryTaskId: string | null
  factoryRevision: number | null; factoryMeta: Omit<WorkFactoryEvidence, 'hasAnsweredQuestion'> | null
}
const snoozes = 'SELECT * FROM inbox_snoozes UNION ALL SELECT * FROM inbox_conversation_snoozes'
const key = (type: string, id: string) => `${type}:${id}`

function projectInboxEntry(s: SourceRow, done = false, completionAction?: string | null): InboxEntry {
  const snoozedUntil = s.snoozedUntil?.toISOString() ?? null
  const status = done || !s.pending ? 'done' : snoozedUntil ? 'snoozed' : 'pending'
  const actions = status === 'done' ? s.dismissalId && s.pending ? ['reopen'] : s.rejectedAt ? ['undo_reject'] : []
    : [...(s.type === 'suggestion' ? ['accept', 'reject'] : ['open', ...(s.canReply && s.reason === 'needsReply' ? ['reply'] : []), 'dismiss']), status === 'snoozed' ? 'reopen' : 'snooze']
  const projected = projectInboxWorkStatus({
    type: s.type, pending: s.pending, reason: s.reason ?? null, completionAction, factory: s.factoryMeta,
  }, status)
  return {
    ...(s.source === 'foreman' && { question: s.title }),
    id: s.id, type: s.type, source: s.source, occurredAt: s.occurredAt.toISOString(), title: s.threadTitle ?? s.title, issueId: s.issueId, ownerId: s.ownerId,
    pending: s.pending, rejectedBy: s.rejectedBy ?? null, canReply: s.canReply ?? false, runId: s.runId ?? null, reason: s.reason ?? null,
    rejectedAt: s.rejectedAt?.toISOString() ?? null, status, snoozedUntil, actions,
    workStatus: projected.workStatus, attentionKind: projected.attentionKind,
    threadId: s.threadId ?? null, botId: s.botId ?? null, factoryTaskId: s.factoryTaskId ?? null,
    factoryRevision: s.factoryRevision ?? null, factoryStage: projected.factoryStage, needsYouKind: needsYouKindOf(projected.attentionKind),
  }
}

// All Inbox views, counts and item commands share this authorized source.
// A teammate's pending handoff may be visible while only its owner can reply.
function sourceQuery(userId: string, workspaceId: string, scope: Scope, type?: string, id?: string, taskIds?: readonly string[]) {
  // The binding supplies the same $1 owner and $2 workspace used throughout this query.
  const standalone = dialect.sqlToQuery(standaloneRunBinding(userId, workspaceId, sql`latest.id`))
  return { text: `
    WITH sources AS (
      SELECT i.id,'task' AS type,'agent' AS source,i.title,i.id AS "issueId",i."userId" AS "ownerId", i."updatedAt" AS "occurredAt",
        (r.id IS NOT NULL) AS "canReply",
        attention.reason IS NOT NULL AS pending,
        NULL::timestamptz AS "rejectedAt", NULL::text AS "rejectedBy", coalesce(r.id,shared.id) AS "runId",
        attention.reason, questions.total AS "questionCount",
        r.thread_id AS "threadId",
        CASE WHEN factory.allowed THEN factory."botId" ELSE coalesce(r."botId", shared."botId") END AS "botId",
        CASE WHEN factory.allowed THEN factory.id END AS "factoryTaskId",
        CASE WHEN factory.allowed THEN factory.revision END AS "factoryRevision",
        ${inboxFactoryMetaSql} AS "factoryMeta"
      FROM issues i
      ${inboxFactoryLateralSql}
      LEFT JOIN LATERAL (
        SELECT ${runFacts}
        FROM agent_runs
        WHERE "issueId"=i.id AND "workspaceId"=i."workspaceId" AND "userId"=$1
          AND "deletedAt" IS NULL AND COALESCE("threadRelation", '') NOT IN ('side', 'fork', 'subagent')
          AND (factory.allowed IS NOT TRUE OR agent_runs.id=factory."runId")
        ORDER BY "createdAt" DESC,id DESC LIMIT 1
      ) r ON true
      -- An authorized teammate may see an explicit request for a reply. Its
      -- existence cannot replace the current reader's Task state or grant
      -- access to the peer's private tool approvals or execution details.
      LEFT JOIN LATERAL (
        SELECT last.id,
          CASE WHEN last."botId" IS NOT NULL
            AND mikka_resource_acl_allowed('account', $1, i."workspaceId", 'bot', last."botId", 'canDiscover')
            THEN last."botId" END AS "botId"
        FROM (
          SELECT id,"botId",status,outcome,"threadReplacedBy" FROM agent_runs
          WHERE r.id IS NULL AND factory.allowed IS NOT TRUE AND "issueId"=i.id AND "workspaceId"=i."workspaceId" AND "userId"<>$1
            AND "deletedAt" IS NULL AND COALESCE("threadRelation", '') NOT IN ('side', 'fork', 'subagent')
          ORDER BY "createdAt" DESC,id DESC LIMIT 1
        ) last WHERE last."threadReplacedBy" IS NULL AND (last.status='waiting_input'
          OR (last.status NOT IN ('queued','preparing','running','finishing','paused','failed') AND last.outcome='needs_input'))
      ) shared ON true
      CROSS JOIN LATERAL (SELECT coalesce(i.content->'attrs'->'mikka',i.content->'attrs'->'orvilo') AS metadata) issue
      CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(issue.metadata->'pullRequests')='array'
        THEN issue.metadata->'pullRequests' ELSE '[]'::jsonb END AS items) pull_requests
      CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE ${activeFactoryQuestion})::integer AS total,
              min(q."updatedAt") FILTER (WHERE ${activeFactoryQuestion}) AS "questionSince",
              bool_or(q."originRunId"=r.id AND ${answeredFactoryQuestion}) AS answered
        FROM factory_questions q
        WHERE q."taskId"=factory.id AND q."issueId"=i.id AND q."userId"=$1
              AND factory.allowed AND NOT factory.completed AND factory.status NOT IN ('cancelled','revoked')
              AND q."candidateId" IS NOT DISTINCT FROM factory."candidateId") questions
      CROSS JOIN LATERAL (SELECT ${runAttention} AS reason) request
      CROSS JOIN LATERAL (SELECT CASE
        WHEN i.status IN ('done','canceled','duplicate') THEN NULL
        WHEN factory.allowed AND factory."mergeIssue" IS NOT NULL AND factory.status NOT IN ('cancelled','revoked') THEN 'blocked'
        WHEN questions.total>0 THEN 'needsReply'
        WHEN factory.allowed AND NOT factory.completed AND factory.status IN ('blocked','failed') THEN factory.status
        WHEN factory.allowed AND NOT factory.completed AND factory.status NOT IN ('cancelled','revoked')
             AND factory.stage='clarify' AND factory.status='waiting' THEN 'needsReply'
        WHEN factory.allowed AND NOT factory.completed AND factory.status NOT IN ('cancelled','revoked')
             AND ((factory.stage='approval' AND factory.status IN ('pending','waiting')) OR (factory.stage='spec' AND factory.status='passed')) THEN 'review'
        WHEN request.reason='needsReply' AND questions.answered THEN
          CASE WHEN r.status IN ('failed','timed_out') OR r.outcome='failed' THEN 'failed' END
        WHEN request.reason IS NOT NULL THEN request.reason
        WHEN r."threadReplacedBy" IS NULL AND r.status IN ('queued','preparing','running','finishing') THEN NULL
        WHEN factory.allowed AND (factory.completed OR factory.stage=ANY($8::text[])) THEN NULL
        WHEN i.status=$6 OR EXISTS(SELECT 1 FROM jsonb_array_elements(pull_requests.items) pr WHERE pr->>'state'=ANY($7::text[])) THEN 'review'
        WHEN r.id IS NULL AND shared.id IS NOT NULL THEN 'needsReply'
        ELSE NULL END AS reason) attention
      WHERE ${taskIds ? 'i.id=ANY($9::uuid[]) AND' : ''} issue.metadata->>'deletedAt' IS NULL AND i."workspaceId"=$2 AND i."ownershipState"='bound'
        AND mikka_resource_acl_allowed('account', $1, i."workspaceId", 'task', i.id, 'canReadContent')
      UNION ALL
      SELECT r.id,'conversation','agent',r.title,NULL::uuid,r."userId",r."updatedAt",
        false,r.current AND request.reason IS NOT NULL,NULL::timestamptz,NULL::text,r.id,request.reason,0,
        r.thread_id,coalesce(t.bot_id,r."botId"),NULL::uuid,NULL::integer,NULL::jsonb
      FROM (
        SELECT ${runFacts}, ${directEvidenceSql('work.standalone')} AS turn,
          work.archived, "updatedAt", work.current, coalesce(nullif(title,''),nullif((${titleFact}),''),'') AS title
        FROM agent_runs JOIN (
          WITH RECURSIVE ${latestThreadRunsSql('r."userId"=$1 AND r."workspaceId"=$2 AND r."issueId" IS NULL')}
          -- Cancellation ends attention for this turn. Revocation removes access to the entire Thread.
          SELECT a.id AS attempt_id,a.id=latest.id AND direct.status IS DISTINCT FROM 'cancelled' AS current,
            (${standaloneReceipt}) AS standalone, root."conversationArchivedAt" IS NOT NULL AS archived
          FROM assigned a JOIN latest USING (root)
          JOIN agent_runs root ON root.id=latest.root
          LEFT JOIN factory_tasks direct ON direct."threadId"=latest.thread_id AND direct."issueId" IS NULL AND direct.reason='direct_turn'
          WHERE root."deletedAt" IS NULL AND root."threadReplacedBy" IS NULL AND COALESCE(root."threadRelation", '') NOT IN ('side', 'fork', 'subagent')
            AND (direct.id IS NULL OR ((${standaloneReceipt}) AND direct.status<>'revoked' AND EXISTS (
              SELECT 1 FROM factory_attempts active WHERE active.id=direct."attemptId"
                AND active."taskId"=direct.id AND active."runId"=latest.id)))
            AND ((${standaloneReceipt}) IS NOT TRUE OR (root."conversationArchivedAt" IS NULL AND EXISTS (${standalone.sql})))
        ) work ON work.attempt_id=id
        WHERE "threadReplacedBy" IS NULL AND "deletedAt" IS NULL AND ($5::uuid IS NULL OR work.current)
      ) r LEFT JOIN threads t ON t.id=r.thread_id AND t.workspace_id=$2 AND t.owner_id=$1
      CROSS JOIN LATERAL (SELECT CASE
        WHEN r.turn IS NOT NULL AND (r.archived OR t.archived_at IS NOT NULL OR r.status='cancelled'
          OR r.turn @> '{"finished":true,"stopRequested":true}') THEN NULL
        ELSE coalesce(${runAttention}, CASE
          WHEN r.turn->>'stopReason'='blocked' THEN 'blocked'
          WHEN r.turn->>'stopReason'='asked_human' OR r.turn @> '{"question":true}' THEN 'needsReply'
          WHEN r.turn IS NOT NULL AND r.status='succeeded' AND (r.outcome='idle'
            OR r.turn->>'finished'='false' OR coalesce(r.turn->>'outcome','') NOT IN ('answer','deliverable')) THEN 'blocked'
        END) END AS reason) request
      UNION ALL
      ${foremanQuestions}
      UNION ALL
      SELECT s.id,'suggestion',s.source,coalesce(s."actionTitle",s.title),NULL::uuid,s."userId",s."occurredAt",false,
        (s."dismissedAt" IS NULL AND s."createdAt">now()-interval '7 days'),s."rejectedAt",s."rejectedBy",NULL::uuid,NULL::text,0,
        NULL::uuid,s."botId",NULL::uuid,NULL::integer,NULL::jsonb FROM suggestions s
      LEFT JOIN bots b ON b.id=s."botId" AND b."ownerId"=s."userId"
      WHERE s."userId"=$1 AND s.shown AND (b."workspaceId"=$2 OR (s."botId" IS NULL AND $3))
    ) SELECT s.*,z."snoozedUntil",d.id AS "dismissalId" FROM sources s
    LEFT JOIN inbox_dismissals d ON d."workspaceId"=$2 AND d."userId"=$1 AND d."itemType"=s.type AND d."itemId"=s.id
      AND d."runId" IS NOT DISTINCT FROM s."runId" AND d.reason=s.reason
    LEFT JOIN (${snoozes}) z
      ON z."workspaceId"=$2 AND z."userId"=$1 AND z."itemType"=s.type AND z."itemId"=s.id
    WHERE ($4::text IS NULL OR s.type=$4) AND ($5::uuid IS NULL OR s.id=$5)
    `, values: [...standalone.params, scope.personal, type ?? null, id ?? null, TASK_REVIEW_STATUS, OPEN_TASK_PR_STATES, FACTORY_HANDOFF_STAGES, ...(taskIds ? [taskIds] : [])] }
}
/** Read the same actionable set as the Inbox for just this authorized board page. */
export async function readTaskAttention(client: Pick<PoolClient, 'query'>, userId: string, workspaceId: string, ids: readonly string[]) {
  const source = sourceQuery(userId, workspaceId, { personal: false }, 'task', undefined, ids)
  const result = await client.query<{ id: string; reason: NonNullable<InboxSource['reason']> }>(
    `SELECT id,reason FROM (${source.text}) eligible WHERE pending AND "snoozedUntil" IS NULL AND "dismissalId" IS NULL`, source.values)
  return new Map(result.rows.map(row => [row.id, row.reason]))
}

// Filter after locating the Bot for this view. A task's current Bot and the
// owner of its past action can differ even when the issue is unchanged.
const byBot = '($9::uuid IS NULL OR "botId"=$9)'

// Resolve a private name only for the authorized thread on this row. A
// historical receipt may point to a different thread than today's pending task.
// Peers without that thread retain the shared issue title.
const inboxTitle = dialect.sqlToQuery(sql`(
  SELECT ${workThreadTitle} FROM ${threads} t
  WHERE t.id=item."threadId" AND t.owner_id=$1 AND t.workspace_id=$2 AND t.kind='work' AND t.archived_at IS NULL
    AND t.bot_id IS NOT DISTINCT FROM item."botId"
    AND ((item.type='conversation' AND item.source='foreman' AND item."ownerId"=$1)
      OR (item.type='task' AND t.issue_id=item."issueId" AND EXISTS (
        SELECT 1 FROM ${agentRuns} r WHERE r.id=item."runId" AND r.thread_id=t.id AND r."userId"=$1
          AND r."workspaceId"=$2 AND r."issueId"=item."issueId" AND r."deletedAt" IS NULL
      )))
) AS "threadTitle"`).sql

// Only the live source determines issue visibility and whether a dismissal can
// be reopened. Mutable stage, revision and Thread state cannot date a receipt.
const receipts = dialect.sqlToQuery(sql`SELECT
    s.id,s.type,s.source,s.title,s."issueId",s."ownerId",s."rejectedAt",s."rejectedBy",
    h.id AS "historyId",h.action,h."actorId",h."createdAt" AS "occurredAt",h.reason,h.answer,
    to_char(h."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt",
    coalesce(s.pending AND h.id=s."dismissalId",false) AS pending,
    CASE WHEN h.id=s."dismissalId" THEN h.id END AS "dismissalId",
    false AS "canReply",NULL::timestamptz AS "snoozedUntil",
    CASE WHEN s.type<>'task' THEN h."runId" WHEN r."userId"=$1 THEN r.id END AS "runId",
    CASE WHEN s.type='task' THEN th.id ELSE s."threadId" END AS "threadId",
    CASE WHEN s.type='task' THEN b.id ELSE s."botId" END AS "botId",
    t.id AS "factoryTaskId",NULL::integer AS "factoryRevision",NULL::jsonb AS "factoryMeta"
  FROM (
    SELECT id,"itemType","itemId",action,"actorId","createdAt","runId","ownerId",NULL::text AS reason,NULL::text AS answer FROM inbox_history
    UNION ALL
    SELECT reply_id,'conversation',attempt_id,'answered',owner_id,created_at,NULL::uuid,owner_id,'needsReply',answer FROM answered
    UNION ALL
    SELECT id,"itemType","itemId",'dismissed',"userId","createdAt","runId",NULL::text,reason,NULL::text FROM inbox_dismissals
    WHERE "workspaceId"=$2 AND "userId"=$1
  ) h JOIN eligible s ON s.type=h."itemType" AND s.id=h."itemId"
  LEFT JOIN ${agentRuns} r ON r.id=h."runId" AND r."issueId"=s."issueId" AND r."workspaceId"=$2
    AND (h."ownerId" IS NULL OR h."ownerId"=r."userId") AND r."deletedAt" IS NULL
  LEFT JOIN ${bots} b ON b.id=r."botId" AND b."ownerId"=r."userId" AND b."workspaceId"=$2 AND b."archivedAt" IS NULL
    AND (r."userId"=$1 OR mikka_resource_acl_allowed('account',$1,$2,'bot',b.id,'canDiscover'))
  LEFT JOIN ${threads} th ON th.id=r.thread_id AND th.workspace_id=$2 AND th.owner_id=$1 AND r."userId"=$1
    AND th.issue_id=s."issueId" AND th.bot_id IS NOT DISTINCT FROM b.id AND th.kind='work' AND th.archived_at IS NULL
  LEFT JOIN ${factoryAttempts} a ON a."runId"=r.id AND r."userId"=$1
  LEFT JOIN ${factoryTasks} t ON t.id=a."taskId" AND t."issueId"=s."issueId" AND t."workspaceId"=$2 AND t."userId"=$1
    AND t."botId" IS NOT DISTINCT FROM r."botId" AND t.status<>'revoked' AND ${sql.raw(factorySourceAllowed)}`).sql

/** The source's own authority is checked on every read/write. Snooze is per
 * viewer, so it never changes a teammate's task or grants execution authority. */
export class InboxStore {
  constructor(readonly pool: Pool, readonly guard: Guard, readonly changed: Changed, readonly arm: () => Promise<void>, readonly now = () => new Date()) {}

  async pendingCounts(reader: InboxReader, workspaceId: string, botId?: string) {
    const userId = typeof reader === 'string' ? reader : reader.id
    return this.guard(reader, workspaceId, async scope => {
      const source = sourceQuery(userId, workspaceId, scope)
      const { rows } = await this.pool.query<{ count: number; suggestionCount: number }>(
        `SELECT coalesce(sum(greatest("questionCount",1)) FILTER (WHERE type <> 'suggestion'), 0)::integer AS count,
                (count(*) FILTER (WHERE type = 'suggestion'))::integer AS "suggestionCount"
         FROM (${source.text}) eligible WHERE ${byBot} AND pending AND "dismissalId" IS NULL AND "snoozedUntil" IS NULL`, [...source.values, botId ?? null])
      return rows[0]
    })
  }

  async list(reader: InboxReader, workspaceId: string, tab: 'pending' | 'done' | 'snoozed', limit: number, cursor?: string, botId?: string): Promise<InboxPage> {
    const userId = typeof reader === 'string' ? reader : reader.id
    return this.guard(reader, workspaceId, async scope => {
      const source = sourceQuery(userId, workspaceId, scope)
      const since = (await this.pool.query<{ historySince: Date }>('SELECT "historySince" FROM inbox_metadata')).rows[0].historySince.toISOString()
      if (tab !== 'done') {
        if (cursor && (!/^(task|suggestion|conversation):/.test(cursor) || !isInboxId(cursor.split(':')[1]))) throw new InboxError('inboxInvalid', 422)
        const { rows: items } = await this.pool.query<SourceRow>(`
          SELECT item.*, ${inboxTitle} FROM (${source.text}) item WHERE ${byBot} AND pending AND "dismissalId" IS NULL AND
            CASE WHEN $10::text='snoozed' THEN "snoozedUntil" IS NOT NULL ELSE "snoozedUntil" IS NULL END
            AND ($11::text IS NULL OR (type||':'||id)>$11) ORDER BY type,id LIMIT $12`, [...source.values, botId ?? null, tab, cursor ?? null, limit + 1])
        return { items: items.slice(0, limit).map(s => projectInboxEntry(s)), nextCursor: items.length > limit ? key(items[limit - 1].type, items[limit - 1].id) : null, historySince: since }
      }
      let after: { at: string; id: string } | null = null
      if (cursor) {
        try { after = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch (error) { throw new InboxError('inboxInvalid', 422, { cause: error }) }
        if (!after || !/^\d{4}-\d{2}-\d{2}T/.test(after.at) || !Number.isFinite(Date.parse(after.at)) || !isInboxId(after.id)) throw new InboxError('inboxInvalid', 422)
      }
      // Authorization, history ordering and the page bound run in PostgreSQL;
      // the application never loads an account's entire task/history collection.
      const { rows } = await this.pool.query<SourceRow & { historyId: string; action: string; actorId: string; cursorAt: string; answer: string | null }>(`
        WITH answered AS (${answered}),
          eligible AS (${source.text} UNION ALL ${answeredQuestions}), receipts AS (${receipts})
        SELECT item.*, ${inboxTitle} FROM receipts item WHERE ${byBot}
          AND ($10::timestamptz IS NULL OR ("occurredAt","historyId")<($10::timestamptz,$11::uuid))
        ORDER BY "occurredAt" DESC,"historyId" DESC LIMIT $12`, [...source.values, botId ?? null, after?.at ?? null, after?.id ?? null, limit + 1])
      const page = rows.slice(0, limit)
      const items = page.map(row => {
        const entry = projectInboxEntry(row, true, row.action)
        entry.completion = { id: row.historyId, action: row.action, actorId: row.actorId, at: entry.occurredAt, runId: entry.runId ?? null }
        if (row.source === 'foreman' && row.action === 'answered' && row.threadId && row.answer !== null) {
          entry.actions = ['open']
          entry.completion.answer = row.answer
        }
        return entry
      })
      return { items, nextCursor: rows.length > limit ? Buffer.from(JSON.stringify({ at: page.at(-1)!.cursorAt, id: page.at(-1)!.historyId })).toString('base64url') : null, historySince: since }
    })
  }

  async command(reader: InboxReader, command: InboxCommand) {
    const userId = typeof reader === 'string' ? reader : reader.id
    const { workspaceId, type, id, action } = command
    const snoozeTable = type === 'conversation' ? 'inbox_conversation_snoozes' : 'inbox_snoozes'
    if (action === 'snooze' && new Date(command.until).getTime() <= this.now().getTime()) throw new InboxError('inboxInvalid', 422)
    const result = await this.guard(reader, workspaceId, async scope => {
      const tx = await this.pool.connect()
      try {
        await tx.query('BEGIN')
        // All commands for the same inbox item serialize, including no-op replays.
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify([workspaceId, userId, type, id])])
        if (action === 'reject' || action === 'undo_reject') await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`attention:${userId}`])
        if (type === 'suggestion') await tx.query('SELECT id FROM suggestions WHERE id=$1 AND "userId"=$2 FOR UPDATE', [id, userId])
        const source = sourceQuery(userId, workspaceId, scope, type, id)
        const { rows: [item] } = await tx.query<Pick<SourceRow, 'pending' | 'reason' | 'runId' | 'rejectedAt' | 'dismissalId'>>(
          `SELECT pending,reason,"runId","rejectedAt","dismissalId" FROM (${source.text}) eligible`, source.values)
        if (!item) throw new InboxError('inboxNotFound', 404)
        const clearSnooze = () => tx.query(`DELETE FROM ${snoozeTable} WHERE "workspaceId"=$1 AND "userId"=$2 AND "itemType"=$3 AND "itemId"=$4`, [workspaceId, userId, type, id])
        let changed = false
        if (action === 'reject' || action === 'undo_reject') {
          if (type !== 'suggestion') throw new InboxError('inboxInvalid', 422)
          if (action === 'reject') {
            if (!item.pending && !item.rejectedAt) throw new InboxError('inboxConflict', 409)
            const rejected = await tx.query(`UPDATE suggestions SET "rejectedAt"=$3,"rejectedBy"=$2,"dismissedAt"=$3 WHERE id=$1 AND "userId"=$2 AND "dismissedAt" IS NULL`, [id, userId, this.now()])
            changed = Boolean(rejected.rowCount)
            if (changed) {
              await tx.query(`INSERT INTO inbox_history(id,"itemType","itemId","ownerId","actorId",action,"sourceKey") VALUES($1,'suggestion',$2,$3,$3,'rejected',$4)`, [randomUUID(), id, userId, `reject:${randomUUID()}`])
              // A handoff already queued before rejection must not announce the
              // rejected item on the Coordinator's next turn. Share its writer lock.
              await tx.query(`WITH silenced AS (
                UPDATE attention_matters SET state='quiet',reason='person_rejected_suggestion',"runAt"=NULL,recheck=false,"updatedAt"=now()
                WHERE "userId"=$1 AND "suggestionId"=$2 RETURNING id::text)
                UPDATE coordinator_events SET "deliveredAt"=now(),tier='background'
                WHERE "userId"=$1 AND kind='matter_handoff' AND "deliveredAt" IS NULL AND payload->>'matterId' IN (SELECT id FROM silenced)`, [userId, id])
            }
            await clearSnooze()
          } else {
            const undone = await tx.query(`UPDATE suggestions SET "rejectedAt"=NULL,"rejectedBy"=NULL,"dismissedAt"=NULL WHERE id=$1 AND "userId"=$2 AND "rejectedAt" IS NOT NULL`, [id, userId])
            changed = Boolean(undone.rowCount)
            if (changed) await tx.query(`UPDATE attention_matters SET state='waiting',reason=NULL,"updatedAt"=now() WHERE "userId"=$1 AND "suggestionId"=$2 AND state='quiet' AND reason='person_rejected_suggestion'`, [userId, id])
          }
        } else if (action === 'dismiss') {
          if (type === 'suggestion') throw new InboxError('inboxInvalid', 422)
          if (!item.pending || !item.reason) throw new InboxError('inboxConflict', 409)
          const result = await tx.query(`INSERT INTO inbox_dismissals("workspaceId","userId","itemType","itemId","runId",reason)
            VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [workspaceId,userId,type,id,item.runId,item.reason])
          changed = Boolean(result.rowCount)
          if (changed) await clearSnooze()
        } else if (action === 'snooze') {
          if (!item.pending || item.dismissalId) throw new InboxError('inboxConflict', 409)
          const saved = await tx.query(`INSERT INTO ${snoozeTable}("workspaceId","userId","itemType","itemId","snoozedUntil") VALUES($1,$2,$3,$4,$5)
            ON CONFLICT("workspaceId","userId","itemType","itemId") DO UPDATE SET "snoozedUntil"=excluded."snoozedUntil" WHERE ${snoozeTable}."snoozedUntil"<>excluded."snoozedUntil"`, [workspaceId, userId, type, id, command.until])
          changed = Boolean(saved.rowCount)
        } else {
          const restored = item.dismissalId ? await tx.query('DELETE FROM inbox_dismissals WHERE id=$1', [item.dismissalId]) : null
          changed = Boolean((await clearSnooze()).rowCount || restored?.rowCount)
        }
        await tx.query('COMMIT')
        return { changed }
      } catch (error) { await tx.query('ROLLBACK'); throw error } finally { tx.release() }
    })
    if (result.changed) await this.changed(userId, workspaceId)
    if (action === 'snooze') await this.arm()
    return result
  }

  async expire() {
    // A single statement on an independent client commits both deletions before
    // publishing. Concurrent timers cannot return the same persisted snooze twice.
    const client = await this.pool.connect()
    let rows: { userId: string; workspaceId: string }[]
    try {
      rows = (await client.query<{ userId: string; workspaceId: string }>(`WITH legacy AS (DELETE FROM inbox_snoozes WHERE "snoozedUntil"<=$1 RETURNING "userId","workspaceId"),
        conversations AS (DELETE FROM inbox_conversation_snoozes WHERE "snoozedUntil"<=$1 RETURNING "userId","workspaceId")
        SELECT * FROM legacy UNION ALL SELECT * FROM conversations`, [this.now()])).rows
    } finally { client.release() }
    const scopes = new Map(rows.map(row => [JSON.stringify([row.userId, row.workspaceId]), row]))
    await Promise.all([...scopes.values()].map(row => this.changed(row.userId, row.workspaceId)))
  }
}

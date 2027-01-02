import 'server-only'
import { withConversationWorkspace, type ConversationReader } from './conversation-workspace'
import { requireTaskWorkspaceLease, taskReaderScope } from './task-workspace'
import { PgDialect } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { linkedTasksForChats } from './group-task-links'
import { directoryInput, type DirectoryInput, type DirectoryState, type DirectoryTaskLink, type ConversationDirectoryPage } from './conversation-directory-input'
import { agentRuns } from './db/schema'
import { correlatedColumn } from './db/correlated-column'
import { runFailureBrief } from './run-failure-projection'
import { runAwaitingApproval, runDeviceOffline } from './task-state-query'
import { threadUnread } from './thread-read-query'
import { latestThreadRunsSql } from './threads/history-sql'
import { foremanDirectorySql, unassignedForemanRoots } from './threads/foreman-directory'
import type { ThreadQueryable } from './threads/read'
import { threadName } from './issue-threads'
import { directoryPullSchema, type DirectoryPull } from './conversation-directory-input'
import { activeFactoryQuestion, factoryCandidateEvidence, factoryCompletionFacts, factorySourceAllowed } from './factory/public-flow'
import { directEvidenceSql } from './factory/direct-turn-sql'
import { answeredFactoryQuestion, issueFactorySubject } from './factory/issue-subject-sql'
import { threadTitle } from './short-title'
import { workThreadTitle } from './tenant-data/work-thread-state'
import { resolvedSettingSql } from './settings/registry'
import { needsYouKindOf, projectDirectoryWorkStatus, type DirectoryWorkStatusMeta } from './work-attention'

type Row = {
  kind: 'run' | 'chat'; pulls: unknown[]
  threadId: string | null
  id: string; issueId: string | null; identifier: string | null; title: string | null; asked: string
  taskTitle: string | null; agentName: string; pinned: boolean; at: string; state: DirectoryState
  archived: boolean; botId: string | null; unread: boolean; workMeta: DirectoryWorkStatusMeta | null
  folder?: string | null; tags?: string[] | null
}

// Resolve exactly one authorized conversation per root. A pin or
// live question survives the idle threshold. A manual restore restarts its clock.
const dialect = new PgDialect()
const facts = dialect.sqlToQuery(sql`SELECT (${runAwaitingApproval}) AS approval, (${runDeviceOffline}) AS offline, (${runFailureBrief}) AS failure, ${correlatedColumn(agentRuns.status)} AS "runStatus", ${correlatedColumn(agentRuns.outcome)} AS "runOutcome", ${correlatedColumn(agentRuns.pauseReason)} AS "pauseReason", ${correlatedColumn(agentRuns.stopReason)} AS "stopReason", ${correlatedColumn(agentRuns.threadReplacedBy)} IS NOT NULL AS "runReplaced", COALESCE(${correlatedColumn(agentRuns.threadRelation)}, '')='fork' AS "runFork"`)
const unread = dialect.sqlToQuery(threadUnread)
const storedTitle = dialect.sqlToQuery(workThreadTitle).sql

function directoryFactoryLateralSql(owner: string, workspace: string) {
  return `LEFT JOIN LATERAL (
      SELECT t.stage,t.status,t.route,
        (${factorySourceAllowed}) AS allowed,
        (t."botId" IS NOT DISTINCT FROM root."botId" AND subject.thread_id=root.thread_id) AS matches,
        ${factoryCompletionFacts},
        fa."createdAt" AS "attemptCreatedAt",fa."finishedAt" AS "attemptFinishedAt",fq."updatedAt" AS "questionSince",
        EXISTS (SELECT 1 FROM factory_questions q WHERE q."taskId"=t.id AND q."userId"=t."userId" AND q."issueId"=t."issueId"
          AND q."candidateId" IS NOT DISTINCT FROM t."candidateId" AND ${answeredFactoryQuestion}
          AND (q."originRunId"=agent_runs.id OR (q."continuationRunId"=agent_runs.id
            AND agent_runs.status<>'waiting_input' AND agent_runs.outcome IS DISTINCT FROM 'needs_input'))) AS "hasAnsweredQuestion"
      FROM factory_tasks t
      LEFT JOIN factory_attempts fa ON fa.id=t."attemptId" AND fa."taskId"=t.id
      ${factoryCandidateEvidence}
      ${issueFactorySubject}
      LEFT JOIN LATERAL (SELECT "updatedAt" FROM factory_questions q WHERE q."taskId"=t.id AND q."userId"=t."userId" AND q."issueId"=t."issueId"
        AND q."candidateId" IS NOT DISTINCT FROM t."candidateId" AND ${activeFactoryQuestion} ORDER BY q."updatedAt",q.id LIMIT 1) fq ON true
      WHERE i.id IS NOT NULL
        AND root."threadReplacedBy" IS NULL AND NOT f."runReplaced"
        AND COALESCE(root."threadRelation", '') <> 'fork' AND NOT f."runFork"
        AND t."issueId"=i.id AND t."userId"=${owner} AND t."workspaceId"=${workspace}
      ORDER BY t."updatedAt" DESC,t.id DESC LIMIT 1
    ) factory ON true`
}

// Apply the same live gates as publicFactoryState before idle expiry and
// pagination. A task decision can arrive long after its last Run finished.
const pendingFactoryAttention = `factory.allowed AND factory.matches
  AND i.status NOT IN ('done','canceled','cancelled','duplicate')
  AND factory.status NOT IN ('cancelled','revoked') AND NOT factory.merged AND NOT factory.accepted
  AND NOT (factory.stage='execute' AND factory.status='passed' AND factory.route @> '{"outcome":"answer"}')
  AND (factory."mergeIssue" IS NOT NULL OR factory."questionSince" IS NOT NULL OR factory.status IN ('blocked','failed')
    OR (factory.stage='clarify' AND factory.status='waiting')
    OR (factory.stage='spec' AND factory.status='passed')
    OR (factory.stage='approval' AND factory.status IN ('pending','waiting')))`

const directoryWorkMetaSql = `jsonb_build_object(
        'issueStatus',CASE WHEN factory.allowed AND factory.matches IS NOT TRUE THEN nullif(i.status,'review') ELSE i.status END,
        'runStatus',f."runStatus",'runOutcome',f."runOutcome",
        'pauseReason',f."pauseReason",'stopReason',f."stopReason",
        'replaced',(root."threadReplacedBy" IS NOT NULL OR f."runReplaced"),
        'fork',(COALESCE(root."threadRelation", '')='fork' OR f."runFork"),
        'approval',f.approval,'offline',f.offline,'failureDetails',f.failure,'directTurn',${directEvidenceSql()},
        'factory',CASE WHEN factory.allowed AND factory.matches THEN jsonb_build_object(
          'stage',factory.stage,'status',factory.status,'route',factory.route,
          'merged',factory.merged,'mergeIssue',factory."mergeIssue",'accepted',factory.accepted,'questionSince',factory."questionSince",
          'hasAnsweredQuestion',factory."hasAnsweredQuestion",
          'createdAt',factory."attemptCreatedAt",'finishedAt',factory."attemptFinishedAt"
        ) ELSE NULL END
      )`

/** `groups`: the thread directory also lists the group chats the person is a member of (owner 2026-11-25: group chats
 * are threads with more members, resolved-pages.md); organization reads keep named chats only. */
function conversationQuery(groups = false, references?: string) {
  const owner = '$' + (facts.params.length + 1), workspace = '$' + (facts.params.length + 2)
  const tenant = `r."userId"=${owner} AND r."workspaceId"=${workspace}`
  // Keep the entire history of each matching task, including all persisted attempts.
  const scope = references ? `${tenant} AND EXISTS (
    SELECT 1 FROM agent_runs target WHERE target."userId"=${owner} AND target."workspaceId"=${workspace}
      AND (target.id=ANY(${references}::uuid[]) OR target.thread_id=ANY(${references}::uuid[]))
      AND target."issueId" IS NOT DISTINCT FROM r."issueId")` : tenant
  // The resolution rule itself comes from the registry, so this reader cannot drift from readSettings.
  return `WITH RECURSIVE thread_settings AS (
    SELECT ${resolvedSettingSql('archiveIdleAfterDays', owner, workspace)} AS days,
      ${resolvedSettingSql('keepPinnedThreadsActive', owner, workspace)} AS "keepPins"
  ), ${latestThreadRunsSql(scope)}, ambiguous_links AS MATERIALIZED (
    SELECT link.id FROM assigned a
    CROSS JOIN LATERAL (VALUES (a.id),(a.thread_id)) link(id)
    WHERE link.id IS NOT NULL GROUP BY link.id HAVING count(DISTINCT a.root)>1
  ), foreman AS (
    ${foremanDirectorySql(owner, workspace)}
  ), roots AS (
    SELECT 'run'::text AS kind,delivered.pulls,root.id,EXISTS (SELECT 1 FROM assigned receipt JOIN agent_runs ON agent_runs.id=receipt.id
      LEFT JOIN conversation_reads ON conversation_reads."userId"=${owner} AND conversation_reads."conversationId"='run:' || agent_runs.id::text
      WHERE receipt.root=root.id AND (${unread.sql})) AS unread, ${storedTitle} AS title, agents.name AS "agentName",
      root."issueId",i."issuedIdentifier" AS identifier,i.title AS "taskTitle",agent_runs.status AS "runStatus",
      agent_runs."deviceId" AS "currentDeviceId", root."threadReplacedBy" IS NOT NULL AS replaced,
      root."conversationPinnedAt" IS NOT NULL AS pinned,root."conversationArchivedAt" AS manual,
      root."conversationRestoredAt" AS restored,greatest(latest.touched,fm.touched) AS touched,root.folder,root.tags,
      CASE WHEN root."promptTaskStart">=0 AND root."promptTaskLength" BETWEEN 0 AND length(root.prompt)-root."promptTaskStart"::bigint
        THEN left(substr(root.prompt,root."promptTaskStart"+1,root."promptTaskLength"),400) ELSE '' END AS asked,
      t.id AS "threadId", attached.id AS "botId", settings.days,settings."keepPins",
      CASE WHEN fm.owns_status THEN fm.meta ELSE ${directoryWorkMetaSql} END AS "workMeta",
      CASE WHEN fm.owns_status THEN fm.state WHEN agent_runs."threadReplacedBy" IS NOT NULL THEN 'idle'
        WHEN f.offline OR agent_runs."stopReason" IN ('device_lost','quota_exhausted') OR agent_runs.status IN ('waiting_input','paused')
          OR agent_runs."failureDetails"->>'category' IN ('quota','subscription','api_key','access_denied')
          OR agent_runs."failureDetails"->>'code'='run_quota_exceeded' OR agent_runs.outcome='blocked' OR f.approval THEN 'waiting'
        WHEN agent_runs.status IN ('queued','preparing','running','finishing') THEN 'working'
        WHEN agent_runs.outcome='needs_input' THEN 'waiting'
        WHEN agent_runs.status='failed' OR agent_runs.outcome='failed' THEN 'failed'
        WHEN ${pendingFactoryAttention} THEN 'waiting'
        ELSE 'idle' END AS state
    FROM latest JOIN agent_runs root ON root.id=latest.root JOIN agent_runs ON agent_runs.id=latest.id
    JOIN threads t ON t.id=latest.thread_id AND t.workspace_id=${workspace} AND t.owner_id=${owner}
    LEFT JOIN foreman fm ON fm.id=t.id
    LEFT JOIN bots attached ON attached.id=t.bot_id AND attached."workspaceId"=${workspace} AND attached."ownerId"=${owner}
    JOIN agents ON agents.id=root."agentId"
    LEFT JOIN LATERAL (SELECT i.id,i."issuedIdentifier",i.title,i.status FROM issues i WHERE root."issueId" IS NOT NULL AND i.id=root."issueId"
      AND i."workspaceId"=root."workspaceId" AND i."ownershipState"='bound' AND coalesce(i.content->'attrs'->'mikka',i.content->'attrs'->'orvilo')->>'deletedAt' IS NULL
      AND mikka_resource_acl_allowed('account',${owner},i."workspaceId",'task',i.id,'canReadContent') LIMIT 1) i ON true
    CROSS JOIN thread_settings settings
    CROSS JOIN LATERAL (${facts.sql}) f
    ${directoryFactoryLateralSql(owner, workspace)}
      CROSS JOIN LATERAL (
        SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'url',pr->'url','title',pr->'title','state',pr->'state','additions',pr->'additions','deletions',pr->'deletions',
          'head',pr->'branch','headSha',pr->'headSha','author',pr->'author',
          'createdAt',coalesce(pr->'createdAt',to_jsonb(to_char(published AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
        )) ORDER BY pr->>'url'), '[]'::jsonb) AS pulls
        FROM (
          SELECT DISTINCT ON (p."pullRequest"->>'url') p."pullRequest" AS pr,p."createdAt" AS published
          FROM assigned a JOIN run_publications p ON p."runId"=a.id
          WHERE a.root=root.id AND p."userId"=${owner}
            AND p."issueId"=root."issueId" AND p.status='published'
            AND p."pullRequest"->>'state' IN ('draft','open','merged','closed')
          ORDER BY p."pullRequest"->>'url',p."updatedAt" DESC,p."runId" DESC
        ) by_url
      ) delivered
    WHERE root."deletedAt" IS NULL AND COALESCE(root."threadRelation", '') NOT IN ('side', 'subagent') AND (root."issueId" IS NULL OR i.id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM ambiguous_links WHERE id=t.id)
    UNION ALL ${unassignedForemanRoots}
  ), visible AS (
    SELECT *,to_char(touched AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
      (manual IS NOT NULL OR (days>0 AND NOT (pinned AND "keepPins") AND state='idle'
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(pulls) pull WHERE pull->>'state' IN ('open','draft'))
        AND greatest(touched,restored)<now()-days*interval '1 day')) AS archived
    FROM roots
  ), named_chats AS (
    SELECT 'chat'::text AS kind,'[]'::jsonb AS pulls,
      (coalesce(cp."markedUnread",false) OR EXISTS (SELECT 1 FROM conversation_messages unread
        WHERE unread."conversationId"=c.id AND unread.position>coalesce(receipt."lastReadPosition",0)
          AND NOT (unread."authorType"='user' AND unread."authorId"=${owner}))) AS unread,c.id,c.title,NULL::text AS "agentName",
      NULL::uuid AS "issueId",NULL::text AS identifier,NULL::text AS "taskTitle",
      (c."conversationPinnedAt" IS NOT NULL) AS pinned,activity.touched,NULL::text AS folder,NULL::jsonb AS tags,c.title AS asked,
      jsonb_build_object('turnStatus',turn.status) AS "workMeta",
      CASE WHEN turn.status IN ('running','queued') THEN 'working' WHEN turn.status='failed' THEN 'failed' ELSE 'idle' END AS state,
      to_char(activity.touched AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
      (c."conversationArchivedAt" IS NOT NULL OR ((c."conversationPinnedAt" IS NULL OR NOT settings."keepPins") AND settings.days>0
        AND coalesce(turn.status,'idle') NOT IN ('running','queued','failed')
        AND greatest(activity.touched,c."conversationRestoredAt")<now()-settings.days*interval '1 day')) AS archived
    FROM conversations c JOIN conversation_members cm ON cm."conversationId"=c.id AND cm."memberType"='user'
      AND cm."memberId"=${owner} AND cm."leftAt" IS NULL
    CROSS JOIN thread_settings settings
    LEFT JOIN conversation_reads receipt ON receipt."userId"=${owner} AND receipt."conversationId"=c.id::text
    LEFT JOIN chat_preferences cp ON cp."userId"=${owner} AND cp."chatKey"=c.id::text
    LEFT JOIN LATERAL (SELECT m."createdAt" FROM conversation_messages m WHERE m."conversationId"=c.id ORDER BY position DESC LIMIT 1) last ON true
    LEFT JOIN LATERAL (SELECT gt.status FROM group_turns gt WHERE gt."conversationId"=c.id ORDER BY gt."createdAt" DESC,gt."messageId" DESC LIMIT 1) turn ON true
    CROSS JOIN LATERAL (SELECT greatest(c."createdAt",last."createdAt") AS touched) activity
    WHERE c."workspaceId"=${workspace} AND c.kind='group'
      AND (${groups ? `c."creationPurpose"='group' OR ` : ''}(c."creationPurpose"='conversation' AND c."createdBy"=${owner}))
  )`
}

function threadReferenceQuery(userId: string, workspaceId: string, ids: string[], details: boolean) {
  const values = [...facts.params, userId, workspaceId, ids]
  const references = '$' + values.length
  const statement = conversationQuery(false, references) + `
      SELECT DISTINCT link.id AS reference,latest.id AS "runId"${details ? ',roots.title,roots.asked,roots."taskTitle",roots."agentName",roots."runStatus"' : ''}
      FROM roots JOIN latest ON latest.root=roots.id JOIN assigned ON assigned.root=roots.id
      CROSS JOIN LATERAL (VALUES (assigned.id),(roots."threadId")) link(id)
      WHERE link.id=ANY(${references}::uuid[]) AND NOT EXISTS (SELECT 1 FROM ambiguous_links WHERE id=link.id)`
  return { statement, values }
}

/** Resolve only coordinates within the citation read's admitted workspaces.
 * The run reader independently authorizes every name or message payload. */
export async function directoryCitationTargets(database: ThreadQueryable, reader: ConversationReader, workspaceIds: readonly string[], ids: string[]) {
  const { userId, workspaceId } = taskReaderScope(reader)
  if (!workspaceId || !workspaceIds.includes(workspaceId) || !ids.length) return []
  const { statement, values } = threadReferenceQuery(userId, workspaceId, ids, false)
  const { rows } = await database.query(statement, values)
  return rows as { reference: string; runId: string }[]
}

/** Only offer threads the citation reader can bind to a visible Worker turn. */
export async function searchThreadMentions(database: ThreadQueryable, reader: ConversationReader, workspaceId: string, search: string) {
  const { userId } = taskReaderScope(reader)
  return await withConversationWorkspace(reader, workspaceId, async () => {
    const values = [...facts.params, userId, workspaceId, search]
    const needle = '$' + values.length
    const { rows } = await database.query(conversationQuery(false) + `
      SELECT "threadId" AS id,title,asked,"taskTitle","agentName",state
      FROM visible WHERE NOT archived AND "runStatus" IS NOT NULL
        AND (${needle}='' OR strpos(lower(coalesce(title,nullif(trim(asked),''),"taskTitle","agentName")),lower(${needle}))>0
          OR strpos(lower(coalesce(identifier,'')),lower(${needle}))>0)
      ORDER BY pinned DESC,touched DESC,"threadId" DESC LIMIT 20`, values)
    return (rows as (ThreadTitleRow & { id: string; state: DirectoryState })[]).map(row =>
      ({ type: 'thread' as const, id: row.id, title: directoryTitle(row), detail: row.state }))
  }) ?? []
}

/** Resolve a batch of mentions without paging or doing a history lookup per marker. */
export async function directoryThreadReferences(database: ThreadQueryable, reader: ConversationReader, workspaceId: string, ids: string[]) {
  const { userId } = taskReaderScope(reader)
  const result = new Map<string, { runId: string; title: string; status: string }>()
  if (!ids.length) return result
  await withConversationWorkspace(reader, workspaceId, async () => {
    const { statement, values } = threadReferenceQuery(userId, workspaceId, ids, true)
    const { rows } = await database.query(statement, values)
    for (const row of rows as (ThreadTitleRow & { reference: string; runId: string; runStatus: string })[]) {
      result.set(row.reference, { runId: row.runId, title: directoryTitle(row), status: row.runStatus })
    }
  })
  return result
}

export async function effectiveConversationOrganization(
  database: ThreadQueryable, owner: string, workspace: string, kind: Row['kind'], id: string,
) {
  requireTaskWorkspaceLease(owner, workspace)
  const source = kind === 'run' ? 'visible' : 'named_chats'
  const { rows: [row] } = await database.query(
    conversationQuery() + ` SELECT archived,pinned FROM ${source} WHERE id=$${facts.params.length + 3}`,
    [...facts.params, owner, workspace, id],
  )
  return row ? { archived: Boolean(row.archived), pinned: Boolean(row.pinned) } : null
}

type ThreadTitleRow = Pick<Row, 'title' | 'asked' | 'taskTitle' | 'agentName'>

function directoryTitle(row: ThreadTitleRow) {
  return threadTitle({ title: row.title, name: threadName(row.asked, ''), issue: { title: row.taskTitle || row.agentName } })
}

function item(row: Row, linkedTasks?: DirectoryTaskLink[]) {
  const first = linkedTasks?.[0]
  const tags = Array.isArray(row.tags) ? row.tags.filter((t): t is string => typeof t === 'string' && t.length > 0) : []
  const pulls = row.pulls.flatMap((raw): DirectoryPull[] => {
    const parsed = directoryPullSchema.safeParse(raw)
    return parsed.success ? [parsed.data] : []
  })
  const projected = projectDirectoryWorkStatus({
    kind: row.kind,
    archived: Boolean(row.archived),
    state: row.state,
    hasOpenPull: pulls.some(pull => pull.state === 'open' || pull.state === 'draft'),
    ...row.workMeta,
  })
  const needsYouKind = needsYouKindOf(projected.attentionKind)
  return {
    ...(linkedTasks?.length ? { linkedTasks } : {}),
    pulls,
    kind: row.kind, id: row.id, issueId: first?.id ?? row.issueId,
    ...(row.kind === 'run' ? { botId: row.botId } : {}),
    ...(row.threadId ? { threadId: row.threadId } : {}),
    identifier: first?.identifier ?? row.identifier, taskTitle: first?.title ?? row.taskTitle,
    title: row.kind === 'chat' ? row.title ?? '' : directoryTitle(row),
    state: row.state, workStatus: projected.workStatus, attentionKind: projected.attentionKind,
    ...(needsYouKind ? { needsYouKind } : {}),
    ...(projected.factoryStage ? { factoryStage: projected.factoryStage } : {}),
    unread: row.unread, at: row.at, pinned: row.pinned,
    ...(row.folder ? { folder: row.folder } : {}),
    ...(tags.length ? { tags } : {}),
  }
}

/** `projectIssueIds` is the caller's authorized read of `input.projectId` (projects live in the workspace database). */
export type DirectoryScope = { projectIssueIds?: string[] }

export async function conversationDirectory(database: ThreadQueryable, reader: ConversationReader, workspaceId: string, raw: DirectoryInput, scope?: DirectoryScope): Promise<ConversationDirectoryPage> {
  const { userId } = taskReaderScope(reader)
  return await withConversationWorkspace(reader, workspaceId, () => directoryPage(database, userId, workspaceId, raw, scope)) ?? { items: [], cursor: null }
}

// Skip settled conversations before pagination. Keep all rows with evidence
// that can affect attention, including idle runs waiting for a Factory gate.
// Only the ordinary directory projection decides what is actually active.
const activityCandidates = `AND kind='run' AND (state<>'idle' OR "workMeta"->>'issueStatus'='review'
  OR "workMeta"#>>'{factory,status}' IS NOT NULL OR "workMeta"#>>'{directTurn,stopReason}'='asked_human'
  OR "workMeta" @> '{"directTurn":{"question":true}}'
  OR EXISTS (SELECT 1 FROM jsonb_array_elements(pulls) p WHERE p->>'state' IN ('draft','open')))`

async function directoryPage(database: ThreadQueryable, userId: string, workspaceId: string, raw: DirectoryInput, scope?: DirectoryScope): Promise<ConversationDirectoryPage> {
  const input = directoryInput.parse(raw)
  if (input.projectId && !scope?.projectIssueIds) throw new Error('conversationDirectoryProjectUnresolved')
  const param = (i: number) => '$' + (facts.params.length + i)
  const [archived,bot,search,state,id,pinned,at,pullState,kind,project,since,automation] = Array.from({length:12}, (_,i) => param(3+i))
  const statement = conversationQuery(true) + `, candidates AS (
    SELECT kind,pulls,unread,id,title,"agentName","issueId",identifier,"taskTitle",pinned,touched,folder,tags,asked,state,at,archived,"botId","threadId","workMeta" FROM visible
    UNION ALL
    SELECT n.kind,n.pulls,n.unread,n.id,n.title,n."agentName",n."issueId",n.identifier,n."taskTitle",n.pinned,n.touched,n.folder,n.tags,n.asked,n.state,n.at,n.archived,${bot}::uuid,NULL::uuid,n."workMeta" FROM named_chats n
      WHERE ${bot}::uuid IS NULL OR EXISTS (SELECT 1 FROM conversation_members cm JOIN bots b ON b.id=${bot} AND b."ownerId"=${param(1)} AND b."workspaceId"=${param(2)}
        WHERE cm."conversationId"=n.id AND cm."memberType"='bot' AND cm."memberId"=b.id::text AND cm."leftAt" IS NULL)
  ) SELECT * FROM candidates WHERE (${archived}::boolean IS NULL OR archived=${archived})
    ${input.activity ? activityCandidates : ''}
    AND (${pullState}='all' OR (${pullState}='linked' AND jsonb_array_length(pulls)>0) OR pulls @> jsonb_build_array(jsonb_build_object('state',${pullState}::text)))
    AND (${bot}::uuid IS NULL OR "botId"=${bot}) AND (${state}='all' OR state=${state})
    AND (${project}::uuid[] IS NULL OR "issueId"=ANY(${project}::uuid[]))
    AND (${since}::timestamptz IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements(pulls) pull WHERE (pull->>'createdAt')::timestamptz>=${since}::timestamptz))
    AND (${automation}::uuid IS NULL OR (kind='run' AND EXISTS (SELECT 1 FROM issues made WHERE made.id=candidates."issueId" AND made.source_schedule_id=${automation}::uuid)))
    AND (${search}='' OR strpos(lower(coalesce(title,nullif(trim(asked),''),"taskTitle","agentName")),lower(${search}))>0 OR strpos(lower(coalesce(identifier,'')),lower(${search}))>0)
    AND (${id}::uuid IS NULL OR (pinned,touched,candidates.id,kind)<(${pinned}::boolean,${at}::timestamptz,${id}::uuid,coalesce(${kind}::text,'')))
    ORDER BY pinned DESC,touched DESC,candidates.id DESC,kind DESC LIMIT 101`
  const rows = (await database.query(statement,[...facts.params,userId,workspaceId,input.archived === 'any' ? null : input.archived,input.botId ?? null,
    input.search,input.state,input.cursor?.id ?? null,input.cursor?.pinned ?? null,input.cursor?.at ?? null,input.pullState,input.cursor?.kind ?? null,
    scope?.projectIssueIds ?? null,input.since ?? null,input.automationId ?? null])).rows as Row[]
  const page = rows.slice(0,100), last = page.at(-1)
  const linked = await linkedTasksForChats(database, userId, workspaceId, page.filter(row => row.kind === 'chat').map(row => row.id))
  const needle = input.search.toLowerCase()
  const items = page.map(row => item(row, row.kind === 'chat' ? linked.get(row.id) : undefined))
    .filter(row => !needle || row.title.toLowerCase().includes(needle) || (row.identifier ?? '').toLowerCase().includes(needle))
  return { items: input.activity ? items.filter(row => row.workStatus === 'working' || row.workStatus === 'needs_you') : items,
    cursor: rows.length>page.length && last ? {id:last.id,at:last.at,pinned:last.pinned,kind:last.kind} : null }
}

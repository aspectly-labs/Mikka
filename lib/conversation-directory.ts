import 'server-only'
import { withConversationWorkspace, type ConversationReader } from './conversation-workspace'
import { requireTaskWorkspaceLease, taskReaderScope } from './task-workspace'
import { PgDialect } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { chatsForLinkedTasks, linkedTasksForChats } from './group-task-links'
import { taskNotDeleted } from './issue-visibility-policy'
import { directoryInput, type DirectoryInput, type DirectoryState, type DirectoryTaskLink, type ConversationDirectoryPage } from './conversation-directory-input'
import { runAwaitingApproval, runDeviceOffline } from './task-state-query'
import { threadUnread } from './thread-read-query'
import { runBotId } from './run-bot-name'
import { runChainSql, RUN_CHAIN_MAX_DEPTH, type RunChainQueryable } from './run-chain'
import { UNFINISHED_RUN_STATUSES } from './agent-run-statuses'
import { threadName } from './issue-threads'
import { directoryPullSchema, type DirectoryPull } from './conversation-directory-input'
import { threadTitle } from './short-title'
import { resolvedSettingSql } from './settings/registry'

type Row = {
  kind: 'run' | 'chat'; pulls: unknown[]
  threadId: string | null
  id: string; issueId: string | null; identifier: string | null; title: string | null; asked: string
  taskTitle: string | null; agentName: string; pinned: boolean; at: string; state: DirectoryState
  botId: string | null; status: string | null; harness: string | null; position: number; unread: boolean
  folder?: string | null; tags?: string[] | null
}

// Both readers resolve exactly one authorized conversation per root. A pin or
// live question survives the idle threshold. A manual restore restarts its clock.
const dialect = new PgDialect()
const activeTask = dialect.sqlToQuery(taskNotDeleted(sql`i.content`))
const facts = dialect.sqlToQuery(sql`SELECT (${runAwaitingApproval}) AS approval, (${runDeviceOffline}) AS offline`)
const unread = dialect.sqlToQuery(threadUnread)
const attribution = dialect.sqlToQuery(sql`SELECT ${runBotId} AS id`)

/** `groups`: the thread directory also lists the group chats the person is a member of (owner 2026-11-25: group chats
 * are threads with more members, resolved-pages.md); the Bot sidebar and the organization reads keep named chats only. */
function conversationQuery(groups = false, references?: string) {
  const owner = '$' + (facts.params.length + 1), workspace = '$' + (facts.params.length + 2)
  const depth = '$' + (facts.params.length + 3)
  const tenant = `r."userId"=${owner} AND r."workspaceId"=${workspace}`
  // Keep the entire history of each matching task, including partially backfilled chains.
  const scope = references ? `${tenant} AND EXISTS (
    SELECT 1 FROM agent_runs target WHERE target."userId"=${owner} AND target."workspaceId"=${workspace}
      AND (target.id=ANY(${references}::uuid[]) OR target.thread_id=ANY(${references}::uuid[]))
      AND target."issueId" IS NOT DISTINCT FROM r."issueId")` : tenant
  // The resolution rule itself comes from the registry, so this reader cannot drift from readSettings.
  return `WITH RECURSIVE thread_settings AS (
    SELECT ${resolvedSettingSql('archiveIdleAfterDays', owner, workspace)} AS days,
      ${resolvedSettingSql('keepPinnedThreadsActive', owner, workspace)} AS "keepPins"
  ), ${runChainSql(scope,depth)}, bindings AS (
    -- Match readOwnedThread across partially migrated attempts, including
    -- histories where only a continuation carries the persisted identity.
    SELECT a.root,min(r.thread_id::text)::uuid AS thread_id
    FROM assigned a JOIN agent_runs r ON r.id=a.id
    GROUP BY a.root HAVING count(DISTINCT r.thread_id)<=1 AND NOT bool_or(a."depthExceeded")
  ), ambiguous_links AS (
    SELECT link.id FROM assigned a JOIN agent_runs r ON r.id=a.id
    CROSS JOIN LATERAL (VALUES (r.id),(r.thread_id)) link(id)
    WHERE link.id IS NOT NULL GROUP BY link.id HAVING count(DISTINCT a.root)>1
  ), latest AS (
    SELECT DISTINCT ON (a.root) a.root,r.id,
      max(greatest(r."lastReplyAt",r."updatedAt",r."createdAt")) OVER (PARTITION BY a.root) AS touched
    FROM assigned a JOIN agent_runs r ON r.id=a.id WHERE NOT a."depthExceeded"
    ORDER BY a.root,r."createdAt" DESC,r.id DESC
  ), roots AS (
    SELECT 'run'::text AS kind,delivered.pulls,root.id,EXISTS (SELECT 1 FROM assigned receipt JOIN agent_runs ON agent_runs.id=receipt.id
      LEFT JOIN conversation_reads ON conversation_reads."userId"=${owner} AND conversation_reads."conversationId"='run:' || agent_runs.id::text
      WHERE receipt.root=root.id AND NOT receipt."depthExceeded" AND (${unread.sql})) AS unread, coalesce(agent_runs.title,root.title) AS title, agents.name AS "agentName",agents.harness,
      root."issueId",root.kind AS "runKind",i."issuedIdentifier" AS identifier,i.title AS "taskTitle",i.status,agent_runs.status AS "runStatus",
      agent_runs."deviceId" AS "currentDeviceId", root."threadReplacedBy" IS NOT NULL AS replaced,
      root."conversationPinnedAt" IS NOT NULL AS pinned,root."conversationArchivedAt" AS manual,
      root."conversationRestoredAt" AS restored,latest.touched,root.source,root.folder,root.tags,
      CASE WHEN root."promptTaskStart">=0 AND root."promptTaskLength" BETWEEN 0 AND length(root.prompt)-root."promptTaskStart"::bigint
        THEN left(substr(root.prompt,root."promptTaskStart"+1,root."promptTaskLength"),400) ELSE '' END AS asked,
      t.id AS "threadId", CASE WHEN t.id IS NULL THEN bot.id ELSE attached.id END AS "botId", settings.days,settings."keepPins",
      CASE WHEN agent_runs."threadReplacedBy" IS NOT NULL THEN 'idle'
        WHEN f.offline OR agent_runs."stopReason" IN ('device_lost','quota_exhausted') OR agent_runs.status IN ('waiting_input','paused')
          OR agent_runs."failureDetails"->>'category' IN ('quota','subscription','api_key','access_denied')
          OR agent_runs."failureDetails"->>'code'='run_quota_exceeded' OR agent_runs.outcome='blocked' OR f.approval THEN 'waiting'
        WHEN agent_runs.status IN ('queued','preparing','running','finishing') THEN 'working'
        WHEN agent_runs.outcome='needs_input' THEN 'waiting'
        WHEN agent_runs.status='failed' OR agent_runs.outcome='failed' THEN 'failed'
        ELSE 'idle' END AS state
    FROM latest JOIN agent_runs root ON root.id=latest.root JOIN agent_runs ON agent_runs.id=latest.id
    JOIN bindings ON bindings.root=root.id
    LEFT JOIN threads t ON t.id=bindings.thread_id AND t.workspace_id=${workspace} AND t.owner_id=${owner}
    LEFT JOIN bots attached ON attached.id=t.bot_id AND attached."workspaceId"=${workspace} AND attached."ownerId"=${owner}
    JOIN agents ON agents.id=root."agentId"
    LEFT JOIN issues i ON i.id=root."issueId" AND i."workspaceId"=root."workspaceId" AND i."ownershipState"='bound'
      AND ${activeTask.sql}
      AND mikka_resource_acl_allowed('account',${owner},i."workspaceId",'task',i.id,'canReadContent')
    CROSS JOIN thread_settings settings
    CROSS JOIN LATERAL (${facts.sql}) f
    LEFT JOIN LATERAL (SELECT matched.id FROM agent_runs JOIN agents ON agents.id=agent_runs."agentId"
      CROSS JOIN LATERAL (${attribution.sql}) resolved JOIN bots matched ON matched.id=resolved.id
        AND matched."workspaceId"=${workspace} AND matched."ownerId"=${owner}
      WHERE agent_runs.id=root.id LIMIT 1) bot ON true
      CROSS JOIN LATERAL (
        SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'url',pr->'url','title',pr->'title','state',pr->'state','additions',pr->'additions','deletions',pr->'deletions',
          'head',pr->'branch','headSha',pr->'headSha','author',pr->'author',
          'createdAt',coalesce(pr->'createdAt',to_jsonb(to_char(published AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
        )) ORDER BY pr->>'url'), '[]'::jsonb) AS pulls
        FROM (
          SELECT DISTINCT ON (p."pullRequest"->>'url') p."pullRequest" AS pr,p."createdAt" AS published
          FROM assigned a JOIN run_publications p ON p."runId"=a.id
          WHERE a.root=root.id AND NOT a."depthExceeded" AND p."userId"=${owner}
            AND p."issueId"=root."issueId" AND p.status='published'
            AND p."pullRequest"->>'state' IN ('draft','open','merged','closed')
          ORDER BY p."pullRequest"->>'url',p."updatedAt" DESC,p."runId" DESC
        ) by_url
      ) delivered
    WHERE root."deletedAt" IS NULL AND root."threadRelation" IS DISTINCT FROM 'subagent' AND (root."issueId" IS NULL OR i.id IS NOT NULL)
      AND (bindings.thread_id IS NULL OR t.id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM ambiguous_links WHERE id=coalesce(t.id,root.id))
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
          AND NOT (unread."authorType"='user' AND unread."authorId"=${owner}))) AS unread,c.id,c.title,NULL::text AS "agentName",NULL::text AS harness,
      NULL::uuid AS "issueId",NULL::text AS identifier,NULL::text AS "taskTitle",NULL::text AS status,
      NULL::text AS "runStatus",(c."conversationPinnedAt" IS NOT NULL) AS pinned,activity.touched,NULL::text AS source,NULL::text AS folder,NULL::jsonb AS tags,c.title AS asked,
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
  const values = [...facts.params, userId, workspaceId, RUN_CHAIN_MAX_DEPTH, ids]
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
export async function directoryCitationTargets(database: RunChainQueryable, reader: ConversationReader, workspaceIds: readonly string[], ids: string[]) {
  const { userId, workspaceId } = taskReaderScope(reader)
  if (!workspaceId || !workspaceIds.includes(workspaceId) || !ids.length) return []
  const { statement, values } = threadReferenceQuery(userId, workspaceId, ids, false)
  const { rows } = await database.query(statement, values)
  return rows as { reference: string; runId: string }[]
}

/** Resolve a batch of mentions without paging or doing a history lookup per marker. */
export async function directoryThreadReferences(database: RunChainQueryable, reader: ConversationReader, workspaceId: string, ids: string[]) {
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

/** Human device view over the same first-class roots and Task ACL as the thread directory. */
export async function activeThreadsOnOwnedDevice(database: RunChainQueryable, reader: ConversationReader, workspaceId: string, deviceId: string, after?: string) {
  const { userId } = taskReaderScope(reader)
  return withConversationWorkspace(reader, workspaceId, async () => {
    const values = [...facts.params, userId, workspaceId, RUN_CHAIN_MAX_DEPTH]
    const device = '$' + values.push(deviceId)
    const statuses = '$' + values.push([...UNFINISHED_RUN_STATUSES])
    const cursor = '$' + values.push(after ?? null)
    const result = await database.query(conversationQuery() + `
      SELECT v.id, v."runStatus" AS status FROM devices d
      LEFT JOIN LATERAL (
        SELECT id,"runStatus" FROM roots WHERE "currentDeviceId"=d.id
          AND NOT replaced AND "runStatus"=ANY(${statuses}::text[])
          AND (${cursor}::uuid IS NULL OR id>${cursor}::uuid)
        ORDER BY id LIMIT 101
      ) v ON true
      WHERE d.id=${device} AND d."ownerId"=$${facts.params.length + 1}
        AND d.kind='local' AND d."removedAt" IS NULL ORDER BY v.id`, values)
    if (!result.rows.length) return null
    const threads = result.rows.slice(0, 100).flatMap(row => row.id ? [{ id: String(row.id), status: String(row.status) }] : [])
    return { threads, cursor: result.rows.length > 100 ? threads.at(-1)!.id : null }
  })
}

export async function effectiveStandaloneOrganization(database: RunChainQueryable, owner: string, workspace: string, id: string) {
  requireTaskWorkspaceLease(owner, workspace)
  const result = await database.query(conversationQuery() + ' SELECT archived,pinned FROM named_chats WHERE id=$' + (facts.params.length+4),
    [...facts.params,owner,workspace,RUN_CHAIN_MAX_DEPTH,id])
  const row=result.rows[0]
  return row ? { archived:Boolean(row.archived), pinned:Boolean(row.pinned) } : null
}

export async function effectiveConversationArchive(database: RunChainQueryable, userId: string, workspaceId: string, rootId: string) {
  requireTaskWorkspaceLease(userId, workspaceId)
  const result = await database.query(conversationQuery() + ' SELECT archived FROM visible WHERE id=$' + (facts.params.length+4),
    [...facts.params,userId,workspaceId,RUN_CHAIN_MAX_DEPTH,rootId])
  return result.rows[0] ? Boolean(result.rows[0].archived) : null
}

type ThreadTitleRow = Pick<Row, 'title' | 'asked' | 'taskTitle' | 'agentName'>

function directoryTitle(row: ThreadTitleRow) {
  return threadTitle({ title: row.title, name: threadName(row.asked, ''), issue: { title: row.taskTitle || row.agentName } })
}

function item(row: Row, linkedTasks?: DirectoryTaskLink[]) {
  const first = linkedTasks?.[0]
  const tags = Array.isArray(row.tags) ? row.tags.filter((t): t is string => typeof t === 'string' && t.length > 0) : []
  return {
    ...(linkedTasks?.length ? { linkedTasks } : {}),
    pulls: row.pulls.flatMap((raw): DirectoryPull[] => {
      const parsed = directoryPullSchema.safeParse(raw)
      return parsed.success ? [parsed.data] : []
    }),
    kind: row.kind, id: row.id, issueId: first?.id ?? row.issueId,
    ...(row.kind === 'run' ? { botId: row.botId } : {}),
    ...(row.threadId ? { threadId: row.threadId } : {}),
    identifier: first?.identifier ?? row.identifier, taskTitle: first?.title ?? row.taskTitle,
    title: row.kind === 'chat' ? row.title ?? '' : directoryTitle(row),
    state: row.state, unread: row.unread, at: row.at, pinned: row.pinned,
    ...(row.folder ? { folder: row.folder } : {}),
    ...(tags.length ? { tags } : {}),
  }
}

/** `projectIssueIds` is the caller's authorized read of `input.projectId` (projects live in the workspace database). */
export type DirectoryScope = { projectIssueIds?: string[] }

export async function conversationDirectory(database: RunChainQueryable, reader: ConversationReader, workspaceId: string, raw: DirectoryInput, scope?: DirectoryScope): Promise<ConversationDirectoryPage> {
  const { userId } = taskReaderScope(reader)
  return await withConversationWorkspace(reader, workspaceId, () => directoryPage(database, userId, workspaceId, raw, scope)) ?? { items: [], cursor: null }
}

async function directoryPage(database: RunChainQueryable, userId: string, workspaceId: string, raw: DirectoryInput, scope?: DirectoryScope): Promise<ConversationDirectoryPage> {
  const input = directoryInput.parse(raw)
  if (input.projectId && !scope?.projectIssueIds) throw new Error('conversationDirectoryProjectUnresolved')
  const param = (i: number) => '$' + (facts.params.length + i)
  const [archived,bot,search,state,id,pinned,at,pullState,kind,project,since,automation,chatIds] = Array.from({length:13}, (_,i) => param(4+i))
  const linkedChatIds = await chatsForLinkedTasks(database, userId, workspaceId, scope?.projectIssueIds ?? [])
  const statement = conversationQuery(true) + `, candidates AS (
    SELECT kind,pulls,unread,id,title,"agentName",harness,"issueId",identifier,"taskTitle",status,pinned,touched,folder,tags,asked,state,at,archived,"botId","threadId" FROM visible
    UNION ALL
    SELECT n.kind,n.pulls,n.unread,n.id,n.title,n."agentName",n.harness,n."issueId",n.identifier,n."taskTitle",n.status,n.pinned,n.touched,n.folder,n.tags,n.asked,n.state,n.at,n.archived,${bot}::uuid,NULL::uuid FROM named_chats n
      WHERE ${bot}::uuid IS NULL OR EXISTS (SELECT 1 FROM conversation_members cm JOIN bots b ON b.id=${bot} AND b."ownerId"=${param(1)} AND b."workspaceId"=${param(2)}
        WHERE cm."conversationId"=n.id AND cm."memberType"='bot' AND cm."memberId"=b.id::text AND cm."leftAt" IS NULL)
  ) SELECT * FROM candidates WHERE (${archived}::boolean IS NULL OR archived=${archived})
    AND (${pullState}='all' OR (${pullState}='linked' AND jsonb_array_length(pulls)>0) OR pulls @> jsonb_build_array(jsonb_build_object('state',${pullState}::text)))
    AND (${bot}::uuid IS NULL OR "botId"=${bot}) AND (${state}='all' OR state=${state})
    AND (${project}::uuid[] IS NULL OR "issueId"=ANY(${project}::uuid[]) OR (kind='chat' AND id=ANY(${chatIds}::uuid[])))
    AND (${since}::timestamptz IS NULL OR EXISTS (SELECT 1 FROM jsonb_array_elements(pulls) pull WHERE (pull->>'createdAt')::timestamptz>=${since}::timestamptz))
    AND (${automation}::uuid IS NULL OR (kind='run' AND EXISTS (SELECT 1 FROM issues made WHERE made.id=candidates."issueId" AND made.source_schedule_id=${automation}::uuid)))
    AND (${search}='' OR strpos(lower(coalesce(title,nullif(trim(asked),''),"taskTitle","agentName")),lower(${search}))>0 OR strpos(lower(coalesce(identifier,'')),lower(${search}))>0)
    AND (${id}::uuid IS NULL OR (pinned,touched,candidates.id,kind)<(${pinned}::boolean,${at}::timestamptz,${id}::uuid,coalesce(${kind}::text,'')))
    ORDER BY pinned DESC,touched DESC,candidates.id DESC,kind DESC LIMIT 101`
  const rows = (await database.query(statement,[...facts.params,userId,workspaceId,RUN_CHAIN_MAX_DEPTH,input.archived === 'any' ? null : input.archived,input.botId ?? null,
    input.search,input.state,input.cursor?.id ?? null,input.cursor?.pinned ?? null,input.cursor?.at ?? null,input.pullState,input.cursor?.kind ?? null,
    scope?.projectIssueIds ?? null,input.since ?? null,input.automationId ?? null,linkedChatIds])).rows as Row[]
  const page = rows.slice(0,100), last = page.at(-1)
  const linked = await linkedTasksForChats(database, userId, workspaceId, page.filter(row => row.kind === 'chat').map(row => row.id))
  const needle = input.search.toLowerCase()
  return { items: page.map(row => item(row, row.kind === 'chat' ? linked.get(row.id) : undefined)).filter(row => !needle || row.title.toLowerCase().includes(needle) || (row.identifier ?? '').toLowerCase().includes(needle)),
    cursor: rows.length>page.length && last ? {id:last.id,at:last.at,pinned:last.pinned,kind:last.kind} : null }
}

/** A single bounded result per visible Bot, independent of thread-list paging. */
export async function conversationSidebar(database: RunChainQueryable, reader: ConversationReader, workspaceId: string, botId?: string, options?: { nestChecks?: boolean }) {
  const { userId } = taskReaderScope(reader)
  return await withConversationWorkspace(reader, workspaceId, () => sidebarRows(database, userId, workspaceId, botId, options?.nestChecks)) ?? {}
}

async function sidebarRows(database: RunChainQueryable, userId: string, workspaceId: string, botId?: string, nestChecks?: boolean) {
  const values = [...facts.params, userId, workspaceId, RUN_CHAIN_MAX_DEPTH]
  const botFilter = botId ? `AND "botId"=$${values.push(botId)}::uuid` : ''
  const parentFilter = nestChecks ? `WHERE v."issueId" IS NULL OR v."runKind" IN ('implement','plan') OR NOT EXISTS (
      SELECT 1 FROM visible parent WHERE parent."issueId"=v."issueId" AND parent."botId"=v."botId"
        AND parent."runKind" IN ('implement','plan') AND NOT parent.archived AND parent.source IS DISTINCT FROM 'mcp'
    )` : ''
  const statement = conversationQuery() + `, bot_rows AS (
    SELECT kind,pulls,unread,id,title,"agentName",harness,"issueId",identifier,"taskTitle",status,"runStatus",pinned,touched,source,folder,tags,asked,state,at,archived,"botId","threadId"
    FROM visible v ${parentFilter}
    UNION ALL
    SELECT n.*,b.id AS "botId",NULL::uuid AS "threadId" FROM named_chats n JOIN conversation_members cm ON cm."conversationId"=n.id AND cm."memberType"='bot' AND cm."leftAt" IS NULL
      JOIN bots b ON b.id::text=cm."memberId" AND b."workspaceId"=$${facts.params.length+2} AND b."ownerId"=$${facts.params.length+1}
  ), ranked AS (
    SELECT *,count(*) FILTER (WHERE unread) OVER (PARTITION BY "botId")::integer AS "unreadCount",
      row_number() OVER (PARTITION BY "botId" ORDER BY pinned DESC,
      CASE WHEN state IN ('waiting','failed') THEN 0 WHEN state='working' THEN 1 WHEN status IN ('done','canceled','duplicate') OR "runStatus" IN ('succeeded','failed','stopped','cancelled','canceled') THEN 3 ELSE 2 END,
      touched DESC,id DESC,kind DESC)::integer AS position
    FROM bot_rows WHERE NOT archived AND "botId" IS NOT NULL AND source IS DISTINCT FROM 'mcp' ${botFilter}
  ) SELECT * FROM ranked WHERE position<=9 ORDER BY "botId",position`
  const rows = (await database.query(statement, values)).rows as (Row & { unreadCount: number })[]
  const linked = await linkedTasksForChats(database, userId, workspaceId, rows.filter(row => row.kind === 'chat' && row.position <= 8).map(row => row.id))
  const bots: Record<string,{ items: (ReturnType<typeof item> & {harness:string | null; status:string | null})[]; more:boolean; unreadCount:number }> = {}
  for (const row of rows) {
    const group = bots[row.botId!] ??= {items:[],more:false,unreadCount:row.unreadCount}
    if (row.position===9) group.more=true
    else group.items.push({...item(row, row.kind === 'chat' ? linked.get(row.id) : undefined),harness:row.harness,status:row.status})
  }
  return bots
}

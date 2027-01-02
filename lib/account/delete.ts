import { readBotsKeptAfterDeletion, lockRunsKeptAfterDeletion, releaseRetainedWorkThreads } from '@/lib/tenant-data/bot-ownership'
import 'server-only'
import type { PoolClient } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { getTableName, type Table } from 'drizzle-orm'
import { workspaceDb } from '@/lib/workspace-db'
import { agentRuns, artifacts, artifactVersions, bots, issues, runCaptures, runCheckpoints, runMessages } from '@/lib/db/schema'
import { chatAttachments } from '@/lib/chat-attachments/table'
import { querySql } from '@/lib/primitives/pg-sql'
import * as workspaceSchema from '@/lib/db/workspace-schema'
import * as teamSchema from '@/lib/db/team-schema'
import * as projectSchema from '@/lib/db/project-schema'
import { GovernanceError } from '@/lib/governance/errors'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { workspaceListScopesBeforeChange, workspaceListScopeChanged, workspaceListChanged } from '@/lib/live/lists'
import {
  deleteSoloTeamAndWorkspaceRows,
  deleteUserMembershipsAndOrganizations,
  localResourceAcl,
  planWorkspaceMemberships,
  queryOwnedTablesAndFkChildren,
  quoteIdent,
  revokeRetainedFactoryState,
  runToFixpoint,
  type DeleteStatement,
  type WorkspaceTx,
} from './delete-helpers'

export { runToFixpoint }

const { workspaces, workspaceMembers, workspaceInvitations } = workspaceSchema
const { teams, teamMembers, teamIssues, teamProjects, teamIssueCreateReceipts, teamIssuePromotionReceipts } = teamSchema
const { projects, projectEvents, projectMembers, projectTasks } = projectSchema
const issuesTable = getTableName(issues)
const agentRunsTable = getTableName(agentRuns)
const botsTable = getTableName(bots)
const runCapturesTable = getTableName(runCaptures)

/**
 * 「删除账户」 (docs/settings-backend/account.md):
 * Removes owner-keyed rows (OWNER_COLUMNS) in APP and solo workspaces, while keeping
 * shared workspaces/team issues/projects, pausing shared bots (已暂停的 Bot, ownerId=NULL)
 * with their threads (KEPT_THREAD_TABLES), and retiring R2 objects post-commit.
 */

/** Columns that name the row's owner, in any table. */
export const OWNER_COLUMNS = ['userId', 'ownerId', 'owner_id', 'user_id'] as const

/** Tables the main transaction must not touch, and why. */
const SKIPPED = new Map<string, string>([
  ['coding_review_sessions', 'revoked capability close target; removed only after gateway close or VM-gone acknowledgement'],
  // Workspace tables live in the workspace database (lib/workspace-db.ts), handled below under their own lock.
  ...[workspaces, workspaceMembers, workspaceInvitations, teams, teamMembers, teamIssues, teamProjects, teamIssueCreateReceipts, teamIssuePromotionReceipts, projects, projectEvents, projectMembers, projectTasks]
    .map(table => [getTableName(table as Table), 'workspace database'] as [string, string]),
  ['mikka_task_identifier_aliases', 'workspace history, removed only with its workspace'],
  // Handled explicitly below: team issues in shared workspaces stay.
  ['task_attachments', 'files follow the task through its delete cascade'],
  [issuesTable, 'special'], ['issue_documents', 'special'], ['issue_versions', 'special'], ['issue_members', 'special'],
  ['conversations', 'special'],
  // Taken by the user row's foreign key.
  ['user', 'user row'],
  ['account_deletion_jobs', 'durable deletion receipt'],
  ['account_deletion_guards', 'restore suppression tombstone'],
  // Org configuration belongs to the Org; userId records only its creator.
  ['enterprise_sso_provider', 'organization configuration'],
  // The SCIM directory is Org-owned; FK clears the account link.
  ['enterprise_scim_user', 'organization directory'],
  ['mikka_organization_members', 'workspace database'],
  ['resource_access_policies', 'authority follows retained source rows; source deletion triggers retire it'],
  ['resource_access_events', 'append-only access audit; contains no content or credential values'],
])
/** Append-only skill-evaluation ledgers: triggers reject every DELETE. */
const IMMUTABLE_PREFIX = 'improvement_'

/**
 * A kept thread's own rows, which stay with it. Any other row the person owns
 * that points at a kept thread still goes: run tokens, computer bindings and
 * thread machines are their credentials and machines, not the thread.
 */
const KEPT_THREAD_TABLES = [getTableName(runMessages), getTableName(runCheckpoints), runCapturesTable, 'run_publications', getTableName(artifacts), 'agent_tool_approvals', 'coordinator_events',
  'coding_workspace_bindings', 'coding_workspace_snapshots', 'coding_workspace_checkpoint_reviews'] as const
const KEPT_FACTORY_TABLES = ['factory_evidence_reads', 'factory_approvals', 'factory_approval_controls',
  'factory_monitor_incidents', 'factory_monitor_observations', 'factory_merges', 'factory_deliverable_acceptances',
  'factory_questions', 'factory_spec_approvals'] as const

/** Kept tenant history is independent of a Bot or a former membership.
 * These ids retain data only; every credential and execution lease still goes. */
interface KeptThreads { bots: string[]; runs: string[]; agents: string[]; artifacts: string[]; factoryTasks: string[]; events: string[]; mailboxes: string[] }
type TaskRetention = Pick<Plan, 'solo' | 'shared' | 'keptIssueIds'>

async function keptThreads(client: Pick<PoolClient, 'query'>, userId: string, plan: TaskRetention): Promise<KeptThreads> {
  const retainedBots = (await readBotsKeptAfterDeletion(client, userId, plan.solo)).rows.map(row => row.id)
  // Task rows are already locked by freezeTaskRetention. A departed member's
  // bound tenant still owns their history; the membership list is not provenance.
  const runs = (await lockRunsKeptAfterDeletion(client, userId, plan.solo, plan.keptIssueIds, retainedBots)).rows
  const runIds = runs.map(row => row.id)
  const retainedArtifacts = (await querySql<{ id: string }>(client, sql`select a.id from ${artifacts} a where a."userId" = ${userId} and (
       a."runId" = any(${sql.param(runIds)}::uuid[]) or a."issueId" = any(${sql.param(plan.keptIssueIds)}::uuid[])
       or (a."workspaceId" is not null and not (a."workspaceId" = any(${sql.param(plan.solo)}::uuid[]))))
     order by a.id for update of a`)).rows.map(row => row.id)
  const factoryTasks = (await client.query<{ id: string }>(
    `select t.id from factory_tasks t where t."userId" = $1 and (
       t."issueId" = any($2::uuid[]) or (t."workspaceId" is not null and not (t."workspaceId" = any($3::uuid[]))))
     order by t.id`, [userId, plan.keptIssueIds, plan.solo])).rows.map(row => row.id)
  const events = runIds.length || factoryTasks.length ? (await client.query<{ id: string }>(
    `select e.id from coordinator_events e where e."userId"=$1 and (
       e."runId"=any($2::uuid[])
       or e.id in (select "sourceEventId" from factory_tasks where id=any($3::uuid[]))
       or e.id in (select unnest(array["sourceEventId","escalationEventId","answerSourceEventId"])
         from factory_questions where "taskId"=any($3::uuid[]))) order by e.id`, [userId, runIds, factoryTasks])).rows.map(row => row.id) : []
  // A mailbox is a history parent, not an execution credential. Preserve the
  // parents referenced by retained runs/messages, then disable their wake path.
  const mailboxes = runIds.length ? (await querySql<{ id: string }>(client, sql`select m.id from session_mailboxes m where m."userId"=${userId} and (
       m."latestRunId"=any(${sql.param(runIds)}::uuid[])
       or m.id in (select "mailboxId" from ${agentRuns} where id=any(${sql.param(runIds)}::uuid[]))
       or m.id in (select unnest(array["mailboxId","senderMailboxId"]) from ${runMessages} where "runId"=any(${sql.param(runIds)}::uuid[])))
     order by m.id for update of m`)).rows.map(row => row.id) : []
  return { bots: retainedBots, runs: runIds, agents: [...new Set(runs.map(row => row.agentId))], artifacts: retainedArtifacts, factoryTasks, events, mailboxes }
}

/** The rows of `table` that stay, as a condition on $2. */
function keptCondition(table: string, kept: KeptThreads): { sql: string; ids: string[] } | null {
  if (table === 'bots') return { sql: 'id = any($2::uuid[])', ids: kept.bots }
  if (table === 'agent_runs') return { sql: 'id = any($2::uuid[])', ids: kept.runs }
  if (table === 'agents') return { sql: 'id = any($2::uuid[])', ids: kept.agents }
  if (table === 'artifacts') return { sql: 'id = any($2::uuid[])', ids: kept.artifacts }
  if (table === 'run_capture_steps') return { sql: `"captureId" in (select id from ${quoteIdent(runCapturesTable)} where "runId" = any($2::uuid[]))`, ids: kept.runs }
  if (table === 'factory_tasks') return { sql: 'id = any($2::uuid[])', ids: kept.factoryTasks }
  if ((KEPT_FACTORY_TABLES as readonly string[]).includes(table)) return { sql: '"taskId" = any($2::uuid[])', ids: kept.factoryTasks }
  if (table === 'coordinator_events') return { sql: 'id = any($2::uuid[])', ids: kept.events }
  if (table === 'session_mailboxes') return { sql: 'id = any($2::uuid[])', ids: kept.mailboxes }
  if (table === 'operation_ledger') return { sql: '"runId"::text = any($2::text[]) or binding->>\'executionRunId\' = any($2::text[])', ids: kept.runs }
  if ((KEPT_THREAD_TABLES as readonly string[]).includes(table)) return { sql: '"runId" is not null and "runId" = any($2::uuid[])', ids: kept.runs }
  return null
}

export type AccountDeletion =
  | { ok: true; receipt?: { id: string; warnings: string[] } }
  | { ok: false; soleAdminOf: string[] }
  | { ok: false; pending: true; id: string; stage: string }

export interface Plan {
  /** Workspaces only this person belongs to: they go entirely. */
  solo: string[]
  /** Workspaces shared with others: only the membership goes. */
  shared: string[]
  /** Frozen from persisted APP task tenancy under row locks before deletion. */
  keptIssueIds: string[]
  keptProjectIds: string[]
}
/** Durable deletion receipts written before Project v2 do not carry this field. */
type CompatiblePlan = Omit<Plan, 'keptProjectIds'> & { keptProjectIds?: string[] }

async function retainedWorkspaceProjects(wtx: WorkspaceTx, userId: string, solo: string[], shared: string[]) {
  return (await wtx.select({ id: projects.id }).from(projects)
    .leftJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .where(or(
      // Quarantine is not proof of personal ownership. Keep its repair evidence
      // inaccessible until a trusted assignment decides the tenant lifecycle.
      and(isNull(projects.workspaceId), eq(projects.userId, userId)),
      and(eq(workspaces.kind, 'team'), solo.length ? sql`not (${workspaces.id} = any(${sql.param(solo)}::uuid[]))` : undefined,
        sql`(${projects.userId} = ${userId} or ${projects.workspaceId} = any(${sql.param(shared)}::uuid[]))`),
    ))).map(row => row.id)
}

/** Old journals may contain an explicitly empty Team-derived Project set.
 * Reconcile it while the Workspace boundary is held, before opening APP, and
 * retain every prior keep decision without expanding the deletion set. */
export async function freezeProjectRetention(wtx: WorkspaceTx, userId: string, plan: CompatiblePlan): Promise<Plan> {
  const keptProjectIds = [...new Set([
    ...(plan.keptProjectIds ?? []), ...await retainedWorkspaceProjects(wtx, userId, plan.solo, plan.shared),
  ])].sort()
  if (keptProjectIds.length && plan.solo.length) {
    const [conflict] = await wtx.select({ id: projects.id }).from(projects)
      .where(and(inArray(projects.id, keptProjectIds), inArray(projects.workspaceId, plan.solo))).limit(1)
    if (conflict) throw new Error('accountDeletionProjectRetentionChanged')
  }
  return { ...plan, keptProjectIds }
}

/** Checks, then deletes the account and everything it owns. The caller has verified the session and the typed email. */
export async function deleteAccount(userId: string, email: string, options: import('./deletion-jobs').AccountDeletionOptions = {}): Promise<AccountDeletion> {
  const { requestAccountDeletion, resumeAccountDeletion } = await import('./deletion-jobs')
  const requested = await requestAccountDeletion(userId, email, undefined, options)
  if (!requested.ok) return requested
  const job = await resumeAccountDeletion(requested.id, options)
  // Runs the account requested stop once its memberships are gone (decision 2026-11-17-2215).
  if (job.stage === 'completed') await (await import('@/lib/run-authority-stop')).stopRunsWithoutAuthority({ userId })
  if (job.stage === 'cancelled' && job.blockedReasons.includes('last_owner')) throw new GovernanceError('last_owner')
  if (job.stage === 'completed') return job.warnings.length ? { ok: true, receipt: { id: job.id, warnings: job.warnings } } : { ok: true }
  return { ok: false, pending: true, id: job.id, stage: job.stage }
}

export async function planWorkspaces(wtx: WorkspaceTx, userId: string): Promise<Plan | { soleAdminOf: string[] }> {
  const planned = await planWorkspaceMemberships(wtx, userId)
  if ('soleAdminOf' in planned) return planned
  const keptProjectIds = await retainedWorkspaceProjects(wtx, userId, planned.solo, planned.shared)
  return { solo: planned.solo, shared: planned.shared, keptIssueIds: [], keptProjectIds }
}

/** Freeze every affected task under APP row locks after the Workspace plan has been locked. */
export async function freezeTaskRetention(client: Pick<PoolClient, 'query'>, userId: string, plan: Plan): Promise<Plan> {
  // Match content writers: Workspace authority is already held, then ACL,
  // then Factory/Task rows. Revoking subject grants later cannot invert this
  // order against an in-flight edit of a retained shared Task.
  if (await localResourceAcl(client)) await querySql(client, sql`select p.kind,p.id from resource_access_policies p where p."ownerId"=${userId}
    or exists(select 1 from resource_access_grants g where g."resourceKind"=p.kind and g."resourceId"=p.id and g."subjectKind"='account' and g."subjectId"=${userId})
    or (p.kind='task' and (p.id=any(${sql.param(plan.keptIssueIds)}::uuid[])
      or exists(select 1 from issue_documents d where d."issueId"=p.id and d."userId"=${userId})
      or exists(select 1 from issue_versions v where v."issueId"=p.id and v."userId"=${userId})
      or exists(select 1 from issue_members m where m."issueId"=p.id and m."userId"=${userId})
      or exists(select 1 from ${agentRuns} r where r."issueId"=p.id and r."userId"=${userId})
      or exists(select 1 from ${artifacts} a where a."issueId"=p.id and a."userId"=${userId})
      or exists(select 1 from factory_tasks f where f."issueId"=p.id and f."userId"=${userId})))
    order by p.kind,p.id for update of p`)
  // Factory writers lock their task before the issue and run. The subject's
  // durable write barrier prevents new rows while this ordered set is held.
  await client.query('select id from factory_tasks where "userId"=$1 order by id for update', [userId])
  const { rows } = await querySql<{ id: string; workspaceId: string | null; ownershipState: string }>(
    client,
    sql`select i.id,i."workspaceId",i."ownershipState" from ${issues} i
     where i."userId"=${userId}
        or exists (select 1 from issue_documents d where d."issueId"=i.id and d."userId"=${userId})
        or exists (select 1 from issue_versions v where v."issueId"=i.id and v."userId"=${userId})
        or exists (select 1 from issue_members m where m."issueId"=i.id and m."userId"=${userId})
        or exists (select 1 from ${agentRuns} r where r."issueId"=i.id and r."userId"=${userId})
        or exists (select 1 from ${artifacts} a where a."issueId"=i.id and a."userId"=${userId})
        or exists (select 1 from factory_tasks t where t."issueId"=i.id and t."userId"=${userId})
        or i.id=any(${sql.param(plan.keptIssueIds)}::uuid[])
     order by i.id for update of i`)
  const solo = new Set(plan.solo), kept = new Set(plan.keptIssueIds)
  for (const row of rows) {
    const deleting = row.ownershipState === 'bound' && row.workspaceId !== null && solo.has(row.workspaceId)
    if (!deleting) kept.add(row.id)
    else if (kept.has(row.id)) throw new Error('accountDeletionTaskRetentionChanged')
  }
  return { ...plan, keptIssueIds: [...kept].sort() }
}

export async function deleteWorkspaceData(
  wtx: WorkspaceTx,
  userId: string,
  emailHash: string,
  plan: CompatiblePlan,
  removedOrganizationIds?: string[],
): Promise<void> {
  const retained = await freezeProjectRetention(wtx, userId, plan)
  const previousLists = await Promise.all([...plan.solo, ...plan.shared].map(async id => ({ id, scopes: await workspaceListScopesBeforeChange(wtx, id) })))
  if (plan.solo.length) {
    await deleteSoloTeamAndWorkspaceRows(wtx, plan.solo)
    const soloProjects = wtx.select({ id: projects.id }).from(projects).where(inArray(projects.workspaceId, plan.solo))
    await wtx.delete(projectEvents).where(inArray(projectEvents.projectId, soloProjects))
    await wtx.delete(projects).where(inArray(projects.workspaceId, plan.solo))
    await wtx.delete(workspaces).where(inArray(workspaces.id, plan.solo))
  }
  await wtx.delete(projectMembers).where(eq(projectMembers.userId, userId))
  await wtx.update(projects).set({ leadUserId: null }).where(eq(projects.leadUserId, userId))
  const kept = retained.keptProjectIds
  const deletedProjects = wtx.select({ id: projects.id }).from(projects)
    .where(kept.length ? and(eq(projects.userId, userId), sql`not (${projects.id} = any(${sql.param(kept)}::uuid[]))`) : eq(projects.userId, userId))
  // Activity belongs to its Project. Authorship alone must not erase another
  // member's shared project history when the author removes their account.
  await wtx.delete(projectEvents).where(inArray(projectEvents.projectId, deletedProjects))
  await wtx.delete(projects).where(kept.length ? and(eq(projects.userId, userId), sql`not (${projects.id} = any(${sql.param(kept)}::uuid[]))`) : eq(projects.userId, userId))
  const deleted = new Set(plan.solo)
  for (const { id, scopes } of previousLists) await workspaceListScopeChanged(wtx, id, scopes, deleted.has(id) ? 'deleted' : 'present')
  await deleteUserMembershipsAndOrganizations(wtx, userId, emailHash, plan.shared, removedOrganizationIds)
}

/** Object references are captured in the same transaction that removes their rows. */
export async function accountStorageKeys(client: Pick<PoolClient, 'query'>, userId: string, plan: TaskRetention): Promise<{ keys: string[]; notBefore: Date }> {
  // Use the same retained rows as the owner sweep, including files attached
  // directly to a retained task without an intervening Bot or run.
  const { runs, artifacts: retainedArtifacts } = await keptThreads(client, userId, plan)
  const { rows } = await querySql<{ key: string; expiresAt: Date | null }>(
    client,
    sql`select v."storageKey" as key,NULL::timestamptz as "expiresAt" from ${artifactVersions} v join ${artifacts} a on a.id=v."artifactId" where a."userId"=${userId} and v."storageKey" is not null and not (a.id = any(${sql.param(retainedArtifacts)}::uuid[]))
     union all select "storageKey","expiresAt" from ${runCaptures} where "userId"=${userId} and "storageKey" is not null and not ("runId" is not null and "runId" = any(${sql.param(runs)}::uuid[]))
     union all select p."storageKey",NULL from run_capture_posters p join ${runCaptures} c on c.id=p."captureId" where c."userId"=${userId} and not (c."runId" = any(${sql.param(runs)}::uuid[]))
     union all select b."storageKey",NULL from drive_blobs b where b."ownerId"=${userId} and b."storageKey" is not null
     union all select 'capture-uploads/' || "userId" || '/runs/' || "runId" || '/captures/' || id || '.' ||
       CASE "contentType" WHEN 'image/png' THEN 'png' WHEN 'image/jpeg' THEN 'jpg' WHEN 'image/webp' THEN 'webp' WHEN 'video/mp4' THEN 'mp4' WHEN 'video/webm' THEN 'webm' END,"expiresAt"
       from ${runCaptures} where "userId"=${userId} AND source='local' AND "expiresAt" IS NOT NULL and not ("runId" is not null and "runId" = any(${sql.param(runs)}::uuid[]))
     union all select "storageKey",NULL from user_avatars where "userId"=${userId} and "storageKey" is not null
     union all select "storageKey",NULL from ${chatAttachments} where "userId"=${userId} and "storageKey" is not null
     union all select "uploadKey","uploadExpiresAt" from ${chatAttachments} where "userId"=${userId} and "uploadKey" is not null
     union all select f."storageKey",NULL from task_attachments f join ${issues} i on i.id=f."taskId"
       where i."userId"=${userId} and not (i.id = any(${sql.param(plan.keptIssueIds)}::uuid[])) and f."storageKey" is not null
     union all select r."storageKey",r."notBefore" from chat_attachment_retirements r join ${issues} i on i.id=r."taskId"
       where i."userId"=${userId} and not (i.id = any(${sql.param(plan.keptIssueIds)}::uuid[]))
     union all select "storageKey","notBefore" from chat_attachment_retirements where "userId"=${userId}
     union all select "storageKey",NULL from account_storage_retirements where "userId"=${userId}`)
  return { keys: [...new Set(rows.map(row => row.key).filter((key): key is string => Boolean(key)))], notBefore: new Date(Math.max(Date.now(), ...rows.map(row => row.expiresAt?.getTime() ?? 0))) }
}

export async function deleteMainAccountData(client: PoolClient, userId: string, plan: CompatiblePlan): Promise<void> {
  const kept = await keptThreads(client, userId, plan)
  if (kept.mailboxes.length) await client.query('update session_mailboxes set disabled=true,"wakeBudget"=0 where id=any($1::uuid[]) and "userId"=$2', [kept.mailboxes, userId])
  // Nobody is left to run their unfinished threads; they stay as stopped.
  if (kept.runs.length) await querySql(client, sql`update ${agentRuns} set status = 'stopped', "stopRequestedAt" = coalesce("stopRequestedAt", now()), "finishedAt" = coalesce("finishedAt", now()), "leaseExpiresAt" = null, "updatedAt" = now()
    where id = any(${sql.param(kept.runs)}::uuid[]) and "userId" = ${userId} and status = any(${sql.param([...UNFINISHED_RUN_STATUSES])}::text[])`)
  // Historical publication receipts stay with the task. Unfinished work loses
  // its approval and lease before the account and its provider credentials go.
  if (kept.runs.length) await client.query(`update run_publications set status='blocked',"errorCode"='issue_unavailable',
    "pushApproved"=false,"leaseToken"=null,"leaseExpiresAt"=null,"updatedAt"=now()
    where "runId"=any($1::uuid[]) and "userId"=$2 and status not in ('published','blocked','skipped')`, [kept.runs, userId])
  if (kept.runs.length) {
    await releaseRetainedWorkThreads(client, userId, kept.runs)
    await client.query(`update agent_tool_approvals set status='cancelled',"decidedAt"=coalesce("decidedAt",now())
      where "runId"=any($1::uuid[]) and "userId"=$2 and status in ('pending','approved')`, [kept.runs, userId])
  }
  await revokeRetainedFactoryState(client, userId, kept.factoryTasks)
  if (kept.events.length) await querySql(client, sql`update coordinator_events set
    "botId"=case when "botId" in (select id from ${bots} where "ownerId"=${userId} and not (id=any(${sql.param(kept.bots)}::uuid[]))) then null else "botId" end,
    "deliveredAt"=coalesce("deliveredAt",now()),"wakeLeaseUntil"=null
    where id=any(${sql.param(kept.events)}::uuid[]) and "userId"=${userId}`)
  // Subject grants end with the account; private retained source rows never
  // become shared or readable by an administrator through this cleanup.
  if (await localResourceAcl(client)) {
    await client.query('delete from resource_access_grants where "subjectKind"=\'account\' and "subjectId"=$1', [userId])
    await client.query('delete from resource_access_policies where kind=\'project\' and "ownerId"=$1 and not (id=any($2::uuid[]))', [userId, plan.keptProjectIds])
  }
  const { deleteWorkspaceRows, workspacePublicationErasure } = await import('@/lib/workspace-rows')
  for (const workspaceId of plan.solo) await drizzle(client).execute(workspacePublicationErasure(workspaceId))
  const statements = await deletionStatements(client, userId, plan, kept)
  // Complete child deletes before attempting their execution/task parents.
  const parentOrder = ['factory_tasks', agentRunsTable, 'agents', botsTable, 'device_repos', 'devices', issuesTable]
  await runToFixpoint(client, statements.filter(statement => !parentOrder.includes(statement.table)))
  await runToFixpoint(client, statements.filter(statement => parentOrder.includes(statement.table))
    .sort((left, right) => parentOrder.indexOf(left.table) - parentOrder.indexOf(right.table)))
  // As when a member leaves (releaseDepartingMember): paused until an admin takes the bot over, now with no owner (「待接管」).
  if (kept.bots.length) await querySql(client, sql`update ${bots} set "ownerId" = null, "archivedAt" = coalesce("archivedAt", now()), "updatedAt" = now() where id = any(${sql.param(kept.bots)}::uuid[])`)
  // A workspace only they belong to goes with them: every row keyed by it, whoever wrote it.
  for (const workspaceId of plan.solo) await deleteWorkspaceRows(client, workspaceId)
  await client.query('delete from "user" where id=$1', [userId])
  for (const workspaceId of plan.shared) await workspaceListChanged(client, workspaceId, ['workspace_settings', 'issue_list', 'bot_list', 'group_list'])
}

/** Every delete the account needs in the main database, in no particular order. */
export async function deletionStatements(client: Pick<PoolClient, 'query'>, userId: string, plan: CompatiblePlan, threads?: KeptThreads): Promise<DeleteStatement[]> {
  const keptRows = threads ?? await keptThreads(client, userId, plan)
  const retainedProjects = plan.keptProjectIds ?? await retainedWorkspaceProjects(workspaceDb, userId, plan.solo, plan.shared)
  /** The person's rows of `table`, minus those that stay; `$1` is the person. */
  const ownedRows = (table: string, column: string) => {
    const keep = table === 'project_decisions'
      ? { sql: '"projectId" = any($2::uuid[])', ids: retainedProjects }
      : table === 'project_decision_sources'
        ? { sql: '"decisionId" in (select id from project_decisions where "projectId" = any($2::uuid[]))', ids: retainedProjects }
        : table === 'task_identifier_aliases'
          ? { sql: '"issueId" = any($2::uuid[])', ids: plan.keptIssueIds }
          : keptCondition(table, keptRows)
    return keep
      ? { where: `${quoteIdent(column)} = $1 and not (${keep.sql})`, values: [userId, keep.ids] }
      : { where: `${quoteIdent(column)} = $1`, values: [userId] }
  }
  const { owned, references } = await queryOwnedTablesAndFkChildren(client, OWNER_COLUMNS)
  const ownedTables = owned.filter(row => !SKIPPED.has(row.table) && !row.table.startsWith(IMMUTABLE_PREFIX))
  const ownerColumn = new Map(ownedTables.map(row => [row.table, row.column]))
  const statements: DeleteStatement[] = []
  for (const ref of references) {
    const parentOwner = ownerColumn.get(ref.parent)
    if (!parentOwner || ownerColumn.has(ref.child) || SKIPPED.has(ref.child) || ref.child.startsWith(IMMUTABLE_PREFIX)) continue
    const parentRows = ownedRows(ref.parent, parentOwner)
    statements.push({
      table: ref.child, values: parentRows.values,
      text: `delete from ${quoteIdent(ref.child)} where ${quoteIdent(ref.childColumn)} in (select ${quoteIdent(ref.parentColumn)} from ${quoteIdent(ref.parent)} where ${parentRows.where})`,
    })
  }
  for (const { table, column } of ownedTables) {
    const rows = ownedRows(table, column)
    // Run.mailboxId is NO ACTION while mailbox.latestRunId is SET NULL.
    if (table === 'session_mailboxes' && ownerColumn.has(agentRunsTable)) continue
    if (table === agentRunsTable && ownerColumn.has('session_mailboxes')) {
      const mailbox = ownedRows('session_mailboxes', ownerColumn.get('session_mailboxes')!)
      statements.push({ table, values: [...rows.values, keptRows.mailboxes],
        text: `with removed_mailboxes as (delete from session_mailboxes where ${mailbox.where.replaceAll('$2', '$3')} returning id)
          delete from ${quoteIdent(table)} where ${rows.where}` })
      continue
    }
    statements.push({ table, values: rows.values, text: `delete from ${quoteIdent(table)} where ${rows.where}` })
  }
  const kept = plan.keptIssueIds
  statements.push(
    { table: 'issue_documents', values: [userId, kept], text: 'delete from issue_documents where "userId" = $1 and not ("issueId" = any($2::uuid[]))' },
    { table: 'issue_versions', values: [userId, kept], text: 'delete from issue_versions where "userId" = $1 and not ("issueId" = any($2::uuid[]))' },
    { table: 'issue_members', values: [userId, kept], text: 'delete from issue_members where ("userId" = $1 and not ("issueId" = any($2::uuid[]))) or "memberId" = $1' },
    { table: issuesTable, values: [userId, kept], text: `delete from ${quoteIdent(issuesTable)} where "userId" = $1 and not (id = any($2::uuid[]))` },
    // Public links the person made to a kept thread's files close with their account.
    { table: 'artifact_shares', values: [userId], text: 'delete from artifact_shares where "createdBy" = $1' },
    { table: 'run_capture_shares', values: [userId], text: 'delete from run_capture_shares where "createdBy" = $1' },
    { table: 'conversation_members', values: [userId], text: `delete from conversation_members where "memberType" = 'user' and "memberId" = $1` },
    {
      // A group chat in a shared workspace stays while anyone else is in it.
      table: 'conversations', values: [userId, plan.shared],
      text: `delete from conversations c where c."createdBy" = $1 and not (
        c.kind = 'group' and c."workspaceId" = any($2::uuid[])
        and exists (select 1 from conversation_members m where m."conversationId" = c.id and m."memberType" = 'user' and m."memberId" <> $1 and m."leftAt" is null))`,
    },
  )
  return statements
}

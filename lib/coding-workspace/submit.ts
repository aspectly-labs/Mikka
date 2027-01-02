import 'server-only'
import type { Pool, QueryResultRow } from 'pg'
import { sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { agentRuns, coordinatorEvents, issues, runMessages } from '../db/schema'
import { notifyDeviceWork } from '../device-gateway-notify'
import { factoryEventId } from '../factory/event-id'
import { lockFactoryCompletionTasks } from '../run-completion-effects'
import { readRunChain } from '../threads/read'
import { ActionFailureError } from '../action-error'
import { assertActiveTurnSteer, sendOwnedRunMessageInTransaction } from '../run-control'
import { acquireWorkspaceMembership } from '../workspace-membership-guard'
import { MailboxError } from '../mailbox-error'
import { writeTransaction } from '../operations/write-transaction'
import { assertRunVisibility, resolveRunWorktree, type WorkspaceActor, type WorkspaceQuery } from './identity'
import type { resolveFileMentions } from './mentions'
import { assertWorkspaceResultMaskPolicy } from './requests'

const dialect = new PgDialect()
const querySql = <T extends QueryResultRow = QueryResultRow>(db: WorkspaceQuery, statement: SQL) => {
  const { sql: text, params } = dialect.sqlToQuery(statement)
  return db.query<T>(text, params)
}

type Submission = { runId: string; repoId: string; text: string; requestId: string; delivery?: 'steer' }

function submission(actor: WorkspaceActor, input: Submission, ids: readonly string[]) {
  const messageId = factoryEventId('coding-workspace-message', `${actor.userId}:${input.requestId}`)
  const binding = { mode: 'message', requestId: input.requestId, requestedRunId: input.runId, delivery: input.delivery,
    fileSelection: { workspaceId: actor.workspaceId, repoId: input.repoId, ids: [...new Set(ids)] } }
  return { messageId, binding }
}

// Check the committed owner message and its immutable selection before rereading
// mutable files. A receipt never returns file contents.
export async function fileMentionReceipt(database: WorkspaceQuery, membership: WorkspaceQuery, actor: WorkspaceActor, input: Submission, ids: readonly string[]) {
  const { messageId, binding } = submission(actor, input, ids)
  const stmt = dialect.sqlToQuery(sql`
    SELECT r.id IS NOT NULL AS authorized,r."issueId",m."runId"=${input.runId} AND m.origin='owner' AND m.text=${input.text} AND (e.payload->'threadSubmission')-'rootRunId'=${JSON.stringify(binding)}::jsonb AS matches
    FROM ${runMessages} m LEFT JOIN ${coordinatorEvents} e ON e.id=m.id AND e."userId"=m."userId"
    LEFT JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."userId" AND r."workspaceId"=${actor.workspaceId} AND r."deletedAt" IS NULL
    WHERE m.id=${messageId} AND m."userId"=${actor.userId}`)
  const { rows: [prior] } = await database.query<{ matches: boolean; authorized: boolean; issueId: string | null }>(stmt.sql, stmt.params)
  if (!prior) return null
  if (!prior.authorized) throw new CodingWorkspaceError('workspace_not_found')
  await assertRunVisibility(database, membership, actor, prior.issueId)
  if (!prior.matches) throw new ActionFailureError('submissionConflict')
  return { runId: input.runId, continued: false as const, messageId }
}

/** Supplement the exact observed Run. A stale selection never follows a chain
 * successor or advances a Factory request epoch. Those are separate actions. */
export async function submitFileMentions(database: Pool, membership: Pool,
  actor: WorkspaceActor & { sessionId: string }, input: Submission,
  resolved: Awaited<ReturnType<typeof resolveFileMentions>>, signal?: AbortSignal) {
  if (resolved.identity.runId !== input.runId || resolved.identity.repoId !== input.repoId ||
    resolved.identity.ownerId !== actor.userId || resolved.identity.workspaceId !== actor.workspaceId)
    throw new CodingWorkspaceError('workspace_not_found')
  // Only the user's text is a message. Attachment syntax in selected source stays inert.
  const fileContext = resolved.files.map(file => ({ kind: 'evidence' as const, text: JSON.stringify({
    runId: input.runId, repoId: input.repoId, headSha: resolved.revision.headSha,
    path: file.path, sha256: file.contentSha256, startLine: file.startLine, endLine: file.endLine, content: file.content,
  }) }))
  const { messageId, binding: threadSubmission } = submission(actor, input, resolved.ids)
  let deviceId: string | null = null
  try {
    await writeTransaction(database, async client => {
      await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='10s'")
      signal?.throwIfAborted()
      const factoryBound = await lockFactoryCompletionTasks(client, actor.userId, input.runId)
      const { rows: [scope] } = await querySql<{ issueId: string | null }>(client,
        sql`SELECT "issueId" FROM ${agentRuns} WHERE id=${input.runId} AND "userId"=${actor.userId}`)
      if (!scope) throw new CodingWorkspaceError('workspace_not_found')
      let issueScope: string | undefined
      if (scope.issueId) {
        const issue = await querySql<{ scope: string }>(client, sql`SELECT scope FROM ${issues} WHERE id=${scope.issueId} FOR UPDATE`)
        if (!issue.rowCount) throw new CodingWorkspaceError('workspace_not_found')
        issueScope = issue.rows[0]!.scope
      }
      const run = await querySql<{ issueId: string | null }>(client,
        sql`SELECT "issueId" FROM ${agentRuns} WHERE id=${input.runId} AND "userId"=${actor.userId} FOR UPDATE`)
      if (!run.rowCount || run.rows[0]!.issueId !== scope.issueId) throw new CodingWorkspaceError('workspace_version_conflict')
      // Hold the machine authority rows against revocation/rebinding until the
      // owner message commits, then resolve all their current values again.
      await querySql(client, sql`SELECT d.id,p.id,t.id FROM ${agentRuns} r
        JOIN devices d ON d.id=r."deviceId" JOIN device_repos p ON p.id=r."deviceRepoId"
        JOIN device_tokens t ON t.id=r."deviceTokenId" WHERE r.id=${input.runId} FOR SHARE OF d,p,t`)
      await client.query('SELECT "runId" FROM thread_machines WHERE "runId"=$1 FOR SHARE', [input.runId])
      if (!(await client.query('SELECT id FROM "session" WHERE id=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp() FOR SHARE',
        [actor.sessionId, actor.userId])).rowCount) throw new CodingWorkspaceError('workspace_not_found')
      return { scope, issueScope, factoryBound }
    }, {
      signal,
      guard: (_tx, txSignal) => acquireWorkspaceMembership(membership, actor, txSignal),
      guardedWork: async (client, state, lease, txSignal) => {
        const { scope, issueScope, factoryBound } = state
        if (scope.issueId && issueScope === 'workspace') {
          const link = await lease!.workspaceClient!.query('SELECT "workspaceId" FROM mikka_team_issues WHERE "issueId"=$1 FOR SHARE', [scope.issueId])
          if (link.rows[0]?.workspaceId !== actor.workspaceId) throw new CodingWorkspaceError('workspace_not_found')
        }
        const binding = await resolveRunWorktree(client, lease!.workspaceClient!, actor, input.runId, input.repoId)
        if (binding.identity.bindingId !== resolved.identity.bindingId) throw new CodingWorkspaceError('workspace_version_conflict')
        if (factoryBound && !(await client.query(`SELECT 1 FROM factory_tasks t JOIN factory_attempts a
          ON a.id=t."attemptId" AND a."taskId"=t.id AND a.stage=t.stage
          WHERE a."runId"=$1 AND t."userId"=$2 AND t.status='running' AND a.status='running'`,
        [input.runId, actor.userId])).rowCount) throw new CodingWorkspaceError('workspace_version_conflict')
        if (await fileMentionReceipt(client, lease!.workspaceClient!, actor, input, resolved.ids)) return state
        const chain = await readRunChain(client, actor.userId, input.runId)
        if (chain?.latestRunId !== input.runId) throw new CodingWorkspaceError('workspace_version_conflict')
        const tx = drizzle(client)
        if (input.delivery === 'steer') {
          if (chain.codexPlanEnabled) throw new ActionFailureError('threadDeliveryUnavailable')
          await assertActiveTurnSteer(tx, actor.userId, input.runId)
        }
        deviceId = await sendOwnedRunMessageInTransaction(tx, actor.userId, { runId: input.runId, text: input.text, fileContext, messageId })
        // Bind the receipt to the Run only. It must not wake or advance the Factory.
        const receiptPayload = JSON.stringify({
          text: input.text, postedToChat: true, threadSubmission: { ...threadSubmission, rootRunId: chain.rootRunId },
        })
        await tx.execute(sql`INSERT INTO ${coordinatorEvents} (id,"userId","botId","runId",kind,"dedupeKey",payload,tier,"deliveredAt")
          SELECT ${messageId},"userId","botId",id,'user_message',${`coding-workspace-message:${messageId}`},${receiptPayload}::jsonb,'background',now()
          FROM ${agentRuns} WHERE id=${input.runId} AND "userId"=${actor.userId}`)
        txSignal.throwIfAborted()
        await assertWorkspaceResultMaskPolicy(resolved, actor)
        return state
      },
    })
  } catch (error) {
    // Only map workspace membership revocation (403, pre-commit) to 404.
    // Request aborts, unconfirmed commits, and finalization errors must propagate explicitly.
    if (error instanceof MailboxError && error.status === 403 && !error.commitState && !signal?.aborted) {
      throw new CodingWorkspaceError('workspace_not_found', { cause: error })
    }
    throw error
  }
  notifyDeviceWork(deviceId)
  return { runId: input.runId, continued: false as const, messageId }
}

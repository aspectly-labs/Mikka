import 'server-only'
import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { CodingWorkspaceError, type RunWorktreeIdentity } from '@mikka/protocol/coding-workspace'
import { agentRuns, issues } from '@/lib/db/schema'
import { observeCommitEffects } from '../db/commit-effects'
import { resolveRunWorktree, type WorkspaceActor } from './identity'

const dialect = new PgDialect()
const querySql = <T extends QueryResultRow = QueryResultRow>(db: Pick<Pool | PoolClient, 'query'>, statement: SQL) => {
  const { sql: text, params } = dialect.sqlToQuery(statement)
  return db.query<T>(text, params)
}

export type WorkspaceAuthorizedActor = WorkspaceActor & { credential:
  | { kind: 'session'; id: string }
  | { kind: 'pat'; id: string }
  | { kind: 'device'; id: string; deviceId: string } }
export type WorkspaceAuthorityLease = { signal: AbortSignal; check: () => Promise<void>;
  bindLive: (repoId: string) => ReturnType<typeof resolveRunWorktree> }
export type WorkspaceAuthorityOptions = { live?: RunWorktreeIdentity; signal?: AbortSignal; runLock?: 'share' | 'update';
  /** Trusted host adapters preserve an existing domain's transaction and lock
   * order. Request JSON can never choose these callbacks. */
  beforeRunLock?: (client: PoolClient) => Promise<void>;
  transaction?: { begin: (client: PoolClient) => Promise<void>; commit: (client: PoolClient, workspace: PoolClient) => Promise<void>;
    rollback: (client: PoolClient) => Promise<void>; finish: (client: PoolClient) => void } }
const denied = () => new CodingWorkspaceError('workspace_not_found')

async function lockCredential(client: PoolClient, actor: WorkspaceAuthorizedActor, runId: string) {
  const credential = actor.credential
  const result = credential.kind === 'session'
    ? await client.query('SELECT id FROM "session" WHERE id=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp() FOR SHARE', [credential.id, actor.userId])
    : credential.kind === 'pat'
      ? await client.query(`SELECT id FROM personal_access_tokens WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3
        AND "revokedAt" IS NULL AND ("expiresAt" IS NULL OR "expiresAt">clock_timestamp()) FOR SHARE`, [credential.id, actor.userId, actor.workspaceId])
      : await querySql(client, sql`SELECT t.id FROM device_tokens t JOIN ${agentRuns} r ON r."deviceTokenId"=t.id AND r."userId"=t."userId"
        WHERE t.id=${credential.id} AND t."userId"=${actor.userId} AND r.id=${runId} AND r."deviceId"=${credential.deviceId}
          AND t."revokedAt" IS NULL AND (t."expiresAt" IS NULL OR t."expiresAt">clock_timestamp())
          AND (t."boundDeviceId" IS NULL OR t."boundDeviceId"=${credential.deviceId})
          AND (t."boundWorkspaceId" IS NULL OR t."boundWorkspaceId"=${actor.workspaceId}) FOR SHARE OF t`)
  if (!result.rowCount) throw denied()
}

/** Fetch remote evidence before entering this short transaction. Workspace
 * deletion locks WS before sweeping APP, so take that same order and retain
 * the workspace/member/task-link locks until the APP commit is acknowledged. */
export async function withWorkspaceAuthority<T>(database: Pool, membership: Pool, actor: WorkspaceAuthorizedActor,
  runId: string, work: (client: PoolClient, workspace: PoolClient, lease: WorkspaceAuthorityLease) => Promise<T>,
  options: WorkspaceAuthorityOptions = {}): Promise<T> {
  options.signal?.throwIfAborted()
  const { rows: [initial] } = await querySql<{ issueId: string | null }>(database, sql`SELECT "issueId" FROM ${agentRuns} WHERE id=${runId}`)
  if (!initial) throw denied()
  const workspace = await membership.connect()
  let client: PoolClient | undefined, workspaceFailed = false, appFailed = false, appBegan = false, failed = false
  let result!: T, failure: unknown
  const controller = new AbortController()
  const abort = () => controller.abort()
  options.signal?.addEventListener('abort', abort, { once: true })
  if (options.signal?.aborted) abort()
  const failWorkspace = () => { workspaceFailed = true; abort() }
  const failApp = () => { appFailed = true; abort() }
  workspace.on('error', failWorkspace); workspace.on('end', failWorkspace)
  const check = () => { controller.signal.throwIfAborted(); if (workspaceFailed) throw denied() }
  let live: RunWorktreeIdentity | undefined
  const bindLive = async (repoId: string) => {
    check()
    if (!client || !appBegan) throw denied()
    await querySql(client, sql`SELECT d.id,p.id,t.id FROM ${agentRuns} r JOIN devices d ON d.id=r."deviceId"
      JOIN device_repos p ON p.id=r."deviceRepoId" JOIN device_tokens t ON t.id=r."deviceTokenId"
      WHERE r.id=${runId} FOR SHARE OF d,p,t`)
    await client.query('SELECT "runId" FROM thread_machines WHERE "runId"=$1 FOR SHARE', [runId])
    const checkout = await resolveRunWorktree(client, workspace, actor, runId, repoId)
    if (live && checkout.identity.bindingId !== live.bindingId) throw new CodingWorkspaceError('workspace_version_conflict')
    live = checkout.identity
    return checkout
  }
  const lease: WorkspaceAuthorityLease = { signal: controller.signal, bindLive, check: async () => {
    check()
    if (!client || !appBegan) throw denied()
    await lockCredential(client, actor, runId)
    await workspace.query('SELECT 1')
    check()
  } }
  try {
    await workspace.query('BEGIN')
    await workspace.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='5s'; SET LOCAL idle_in_transaction_session_timeout='20s'")
    if (!(await workspace.query('SELECT id FROM mikka_workspaces WHERE id=$1 FOR SHARE', [actor.workspaceId])).rowCount) throw denied()
    if (!(await workspace.query(`SELECT "userId" FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2 AND status='active' FOR SHARE`,
      [actor.workspaceId, actor.userId])).rowCount) throw denied()
    if (initial.issueId) {
      const link = await workspace.query<{ workspaceId: string; teamId: string }>(
        'SELECT "workspaceId","teamId" FROM mikka_team_issues WHERE "issueId"=$1 FOR SHARE', [initial.issueId])
      if (link.rows.some(value => value.workspaceId !== actor.workspaceId)) throw denied()
      for (const row of link.rows) {
        if (!(await workspace.query('SELECT id FROM mikka_teams WHERE id=$1 AND "workspaceId"=$2 FOR SHARE', [row.teamId, actor.workspaceId])).rowCount) throw denied()
      }
    }
    check()
    client = await database.connect(); observeCommitEffects(client)
    client.on('error', failApp); client.on('end', failApp)
    if (options.transaction) await options.transaction.begin(client)
    else await client.query('BEGIN')
    appBegan = true
    await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='5s'; SET LOCAL idle_in_transaction_session_timeout='20s'")
    await options.beforeRunLock?.(client)
    if (initial.issueId && !(await querySql(client, sql`SELECT id FROM ${issues} WHERE id=${initial.issueId} FOR SHARE`)).rowCount) throw denied()
    const locked = await querySql<{ issueId: string | null }>(client, sql`SELECT "issueId" FROM ${agentRuns} WHERE id=${runId} ${options.runLock === 'update' ? sql`FOR UPDATE` : sql`FOR SHARE`}`)
    if (!locked.rowCount || locked.rows[0]!.issueId !== initial.issueId) throw new CodingWorkspaceError('workspace_version_conflict')
    await lockCredential(client, actor, runId)
    if ((await client.query('SELECT 1 FROM workspace_deletions WHERE id=$1', [actor.workspaceId])).rowCount) throw denied()
    if (options.live && (await bindLive(options.live.repoId)).identity.bindingId !== options.live.bindingId)
      throw new CodingWorkspaceError('workspace_version_conflict')
    result = await work(client, workspace, lease)
    await lockCredential(client, actor, runId)
    if (live && (await resolveRunWorktree(client, workspace, actor, runId, live.repoId)).identity.bindingId !== live.bindingId)
      throw new CodingWorkspaceError('workspace_version_conflict')
    check(); await workspace.query('SELECT 1'); check()
    if (options.transaction) await options.transaction.commit(client, workspace)
    else await client.query('COMMIT')
    appBegan = false
  } catch (error) {
    failed = true; failure = error
    if (appBegan && client && !appFailed) {
      try {
        if (options.transaction) await options.transaction.rollback(client)
        else await client.query('ROLLBACK')
      } catch { appFailed = true }
    }
  } finally {
    options.signal?.removeEventListener('abort', abort)
    client?.removeListener('error', failApp); client?.removeListener('end', failApp)
    if (client) options.transaction?.finish(client)
    abort()
    client?.release(appFailed ? denied() : undefined)
    try { if (!workspaceFailed) await workspace.query('ROLLBACK') }
    catch (cause) { workspaceFailed = true; if (!failed) { failed = true; failure = new CodingWorkspaceError('workspace_not_found', { cause }) } }
    finally { workspace.removeListener('error', failWorkspace); workspace.removeListener('end', failWorkspace); workspace.release(workspaceFailed ? denied() : undefined) }
  }
  if (failed) throw failure
  return result
}

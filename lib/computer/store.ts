import { runChanged } from '../live/panels'
import 'server-only'
import { runListChanged } from '../live/lists'
import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, bots } from '@/lib/db/schema'
import type { ComputerState } from '@mikka/protocol/computer'
import {
  computerGone,
  computerState,
  computerWorkerSha,
  connectComputer,
  connectRunningComputer,
  createComputer,
  installComputerRuntime,
  killComputer,
  observeComputerWorker,
  PolicySandboxUnavailable,
  startDesktop,
  syncDesktopLease,
  viewerGrant,
  type DesktopLease,
} from './e2b-provider'
import { ensureCloudMachine } from './provision'
import { computerPermission, type ComputerPermission } from './permission'
import { computerChanged, computerWorkspaceChanged, machineChanged } from '@/lib/live/computer-state'
import { computerLiveState } from './state-deadline'
import { wakeTokens, wakeWorkflowSoon, workflowWakesEnabled } from '@/lib/workflow-wake'
import { stopRunsForPolicyChange } from '@/lib/run-policy-stop'
import type { WorkVisibility } from '@mikka/protocol/work-visibility'
import { DEFAULT_BOT_SHAPE } from '@/lib/bot-shapes'
import { ActionFailureError } from '@/lib/action-error'
import { causeFields } from '@mikka/protocol/coded-error'

const defaultProvider = {
  computerGone,
  computerState,
  computerWorkerSha,
  connectComputer,
  connectRunningComputer,
  createComputer,
  installComputerRuntime,
  killComputer,
  observeComputerWorker,
  startDesktop,
  syncDesktopLease,
  viewerGrant,
}

export class ComputerError extends Error {
  constructor(public status: number, message: string, options?: ErrorOptions) { super(message, options) }
}
export class TaskWorkspaceArchiveUnavailable extends ComputerError {
  static readonly code = 'task_workspace_archive_unavailable'
  constructor() { super(503, 'Task workspace archive unavailable. Retry the run.') }
}
type Actor = { userId: string; workspaceId: string }
type Bot = { id: string; name: string; ownerId: string; workspaceId: string }
type Machine = { workspaceId: string; ownerId: string; sandboxId: string | null; operationId: string; state: string; errorCode: string | null; runtimeReady: boolean }
type Desktop = { botId: string; ownerId: string; display: number; epoch: number; control: string; controlledBy: string | null; controlUntil: Date | null; lastAction: unknown }

const pgDialect = new PgDialect()
const querySql = <T extends QueryResultRow = QueryResultRow>(client: Pick<PoolClient, 'query'>, statement: SQL) => {
  const { sql: text, params } = pgDialect.sqlToQuery(statement)
  return client.query<T>(text, params)
}

/** Serialize machine allocation and control transitions across server instances. */
export class ComputerStore {
  constructor(private pool: Pool, private runtime: typeof defaultProvider = defaultProvider) {}

  async createBot(actor: Actor, name: string, input: { environmentId: string; id?: string; visibility?: WorkVisibility }) {
    const { createOwnedBot } = await import('@/lib/bot-create')
    const owner = { ownerId: actor.userId, workspaceId: actor.workspaceId }
    try {
      const { id, name: storedName } = await createOwnedBot(owner, { name, shape: DEFAULT_BOT_SHAPE, environmentId: input.environmentId, visibility: input.visibility }, { requestId: input.id })
      return { ...owner, id, name: storedName }
    } catch (error) {
      if (error instanceof ActionFailureError && error.code === 'submissionConflict') throw new ComputerError(409, 'Bot request changed', { cause: error })
      throw error
    }
  }
  async listBots(actor: Actor) {
    return (await querySql<Bot>(this.pool, sql`SELECT id,name,"workspaceId","ownerId" FROM ${bots} WHERE "workspaceId"=${actor.workspaceId} AND "ownerId"=${actor.userId} ORDER BY "createdAt"`)).rows
  }
  async policy(workspaceId: string): Promise<ComputerPermission> {
    const row = (await this.pool.query('SELECT permission FROM workspace_computer_policies WHERE "workspaceId"=$1', [workspaceId])).rows[0]
    const permission = computerPermission(row?.permission)
    if (!permission) throw new Error('Computer policy unavailable')
    return permission
  }
  /** Caller must authorize an active workspace admin. Serializes policy
   * transitions with display wake/control and each actual driver call. */
  async setPolicy(workspaceId: string, permission: ComputerPermission) {
    const client = await this.pool.connect()
    const key = `computer-policy:${workspaceId}`
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key])
      const previous = computerPermission((await client.query('SELECT permission FROM workspace_computer_policies WHERE "workspaceId"=$1', [workspaceId])).rows[0]?.permission)
      const machines = (await client.query<Machine>('SELECT * FROM cloud_machines WHERE "workspaceId"=$1 ORDER BY "ownerId" FOR UPDATE', [workspaceId])).rows
      const desktops = (await client.query<Desktop>('SELECT * FROM bot_desktops WHERE "workspaceId"=$1 ORDER BY display FOR UPDATE', [workspaceId])).rows
      const policy = (await client.query(`INSERT INTO workspace_computer_policies ("workspaceId",permission,version)
        VALUES ($1,$2,CASE WHEN $2='allow' THEN 0 ELSE 1 END)
        ON CONFLICT ("workspaceId") DO UPDATE SET permission=$2,"updatedAt"=now(),
          version=CASE WHEN workspace_computer_policies.permission=$2 THEN workspace_computer_policies.version ELSE workspace_computer_policies.version+1 END
        RETURNING version`, [workspaceId, permission])).rows[0]
      if (previous !== permission) {
        // Local and cloud direct runners use the authority admitted at claim.
        // Revoke that generation through a durable stop, never a per-call read.
        await stopRunsForPolicyChange(client, { kind: 'workspace', workspaceId })
      }
      if (permission === 'deny') {
        // Computer authority admitted under an earlier policy generation
        // cannot carry over. Stop these threads so they cannot appear to resume
        // with stale authority after an administrator re-enables computer use.
        const stopped = await querySql<{ id: string }>(client, sql`
          UPDATE ${agentRuns} r SET "stopRequestedAt"=coalesce(r."stopRequestedAt",now()),"updatedAt"=now(),
          "finishedAt"=CASE WHEN r.status='queued' THEN now() ELSE r."finishedAt" END,
          status=CASE WHEN r.status='queued' THEN 'stopped' ELSE r.status END
          FROM computer_run_bindings b WHERE b."runId"=r.id AND b."workspaceId"=${workspaceId}
            AND r.status=ANY(${sql.param(['queued', 'preparing', 'running', 'paused', 'waiting_input', 'finishing'])}::text[]) RETURNING r.id`)
        for (const { id } of stopped.rows) { await runListChanged(client, id); await runChanged(client, id) }
      }
      const connectForPolicy = async (ownerId: string, sandboxId: string) => {
        try {
          return this.runtime.connectRunningComputer
            ? await this.runtime.connectRunningComputer(ownerId, sandboxId, client)
            : await this.runtime.connectComputer(workspaceId, sandboxId, undefined, undefined, true)
        }
        catch (error) {
          if (error instanceof PolicySandboxUnavailable || computerGone(error)) return null
          throw error
        }
      }
      const sync = async () => {
        for (const machine of machines) {
          if (!machine.sandboxId || !machine.runtimeReady) continue
          const sandbox = await connectForPolicy(machine.ownerId, machine.sandboxId)
          if (!sandbox) continue
          for (const desktop of desktops.filter(d => d.ownerId === machine.ownerId)) await this.runtime.syncDesktopLease(sandbox, this.lease(desktop, permission !== 'deny', Number(policy?.version ?? 0)))
        }
        // Dedicated threads have their own driver lease. Updating only the
        // Bot machine leaves a thread's agent on an old policy.
        const threads = (await querySql<{ sandboxId: string; botId: string; ownerId: string; epoch: number }>(client, sql`
          SELECT t."sandboxId",t."botId",t."ownerId",t.epoch FROM thread_machines t
          JOIN ${bots} b ON b.id=t."botId" AND b."workspaceId"=t."workspaceId" AND b."ownerId"=t."ownerId"
          WHERE t."workspaceId"=${workspaceId} AND t."sandboxId" IS NOT NULL AND t.state IN ('starting','running') ORDER BY t."runId"`)).rows
        for (const thread of threads) {
          const sandbox = await connectForPolicy(thread.ownerId, thread.sandboxId)
          if (!sandbox) continue
          await this.runtime.syncDesktopLease(sandbox, { botId: thread.botId, ownerId: thread.ownerId, display: 1, epoch: thread.epoch, controlledBy: null, controlUntil: 0, computerAllowed: permission !== 'deny', policyVersion: Number(policy?.version ?? 0) })
        }
      }
      // Every transition increments the policy version. The display lock
      // fences older driver leases even if the subsequent database commit fails.
      await sync()
      if (previous !== permission) await computerWorkspaceChanged(client, this.pool, workspaceId)
      await client.query('COMMIT')
      // Web tasks waiting on a person or a slot re-check the policy at once and fail (#1212).
      if (permission === 'deny' && workflowWakesEnabled()) {
        try {
          const tasks = await this.pool.query<{ id: string }>(`SELECT id FROM bot_subagents WHERE "workspaceId"=$1 AND status IN ('queued','running','needs_you')`, [workspaceId])
          for (const { id } of tasks.rows) wakeWorkflowSoon(wakeTokens.subagent(id))
        } catch (error) {
          console.warn('[computer-policy] post-commit subagent wake dispatch failed', { causes: causeFields(error) })
        }
      }
      return { permission }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
  private async bot(actor: Actor, botId: string, client: Pick<Pool, 'query'> = this.pool) {
    const { rows } = await querySql<Bot>(client, sql`SELECT id,name,"workspaceId","ownerId" FROM ${bots} WHERE id=${botId} AND "workspaceId"=${actor.workspaceId} AND "ownerId"=${actor.userId}`)
    if (!rows[0]) throw new ComputerError(404, 'Computer not found')
    return rows[0]
  }
  async state(actor: Actor, botId: string): Promise<ComputerState> {
    const { rows: [row] } = await querySql<{
      machine: ComputerState['machine'] | null; sandboxId: string | null; provisionLeaseUntil: Date | null
      control: ComputerState['control'] | null; controlledBy: string | null; controlUntil: Date | null
      lastAction: ComputerState['lastAction'] | null
    }>(this.pool, sql`SELECT m.state AS machine, m."sandboxId", m."provisionLeaseUntil",
      d.control, d."controlledBy", d."controlUntil", d."lastAction"
      FROM ${bots} b
      LEFT JOIN cloud_machines m ON m."workspaceId" = b."workspaceId" AND m."ownerId" = b."ownerId"
      LEFT JOIN bot_desktops d ON d."botId" = b.id AND d."workspaceId" = m."workspaceId" AND d."ownerId" = m."ownerId"
      WHERE b.id = ${botId} AND b."workspaceId" = ${actor.workspaceId} AND b."ownerId" = ${actor.userId}`)
    if (!row) throw new ComputerError(404, 'Computer not found')
    const provisionDeadline = row.machine === 'waking' ? row.provisionLeaseUntil : null
    const provisionExpired = (now: number) => provisionDeadline != null && new Date(provisionDeadline).getTime() <= now
    let machine: ComputerState['machine'] = row.machine ?? 'sleeping'
    if (row.control === null) {
      const now = Date.now()
      const abandonedProvision = provisionExpired(now)
      return { machine: abandonedProvision ? 'error' : machine === 'waking' ? 'waking' : 'sleeping', control: 'idle',
        live: computerLiveState(actor.workspaceId, abandonedProvision ? [] : [provisionDeadline], now) }
    }
    const deadlines: (Date | null | undefined)[] = []
    if (row.sandboxId && machine !== 'error' && machine !== 'waking') {
      machine = await this.runtime.computerState(actor.workspaceId, row.sandboxId, expiresAt => deadlines.push(expiresAt))
    }
    const held = row.control === 'user' && row.controlUntil != null && new Date(row.controlUntil).getTime() > Date.now()
    if (held) deadlines.push(row.controlUntil)
    const now = Date.now()
    if (provisionExpired(now)) machine = 'error'
    else if (provisionDeadline != null) deadlines.push(provisionDeadline)
    return { machine, control: held ? 'user' : row.control === 'user' ? 'agent' : row.control,
      live: computerLiveState(actor.workspaceId, deadlines, now),
      ...(held && row.controlledBy ? { controlledBy: { userId: row.controlledBy } } : {}), ...(row.lastAction ? { lastAction: row.lastAction } : {}) }
  }
  private lease(d: Desktop, computerAllowed = true, policyVersion = 0): DesktopLease {
    return { botId: d.botId, ownerId: d.ownerId, display: d.display, epoch: d.epoch, controlledBy: d.controlledBy, controlUntil: d.controlUntil ? new Date(d.controlUntil).getTime() / 1000 : 0, computerAllowed, policyVersion }
  }
  async operate(actor: Actor, botId: string, action: 'wake' | 'viewer' | 'takeover' | 'handback', mode: 'view' | 'control' = 'view') {
    await this.bot(actor, botId)
    const sandbox = await ensureCloudMachine(this.pool,actor,this.runtime)
    if (!sandbox) throw new ComputerError(409,'Computer provisioning in progress')
    const client = await this.pool.connect()
    let persistProgress = false
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
      const machine = (await client.query<Machine>('SELECT * FROM cloud_machines WHERE "workspaceId"=$1 AND "ownerId"=$2 FOR UPDATE', [actor.workspaceId,actor.userId])).rows[0]
      if (!machine || machine.sandboxId !== sandbox.sandboxId) throw new ComputerError(409,'Computer allocation changed')
      await this.bot(actor,botId,client)
      let desktop = (await client.query<Desktop>('SELECT * FROM bot_desktops WHERE "botId"=$1 FOR UPDATE', [botId])).rows[0]
      if (!desktop) {
        const next = Number((await client.query('SELECT coalesce(max(display),0)+1 AS n FROM bot_desktops WHERE "workspaceId"=$1 AND "ownerId"=$2', [actor.workspaceId,actor.userId])).rows[0].n)
        if (next > 999) throw new ComputerError(409, 'Desktop limit reached')
        desktop = (await client.query<Desktop>('INSERT INTO bot_desktops ("botId","workspaceId","ownerId",display) VALUES ($1,$2,$3,$4) RETURNING *', [botId, actor.workspaceId, actor.userId, next])).rows[0]
      }
      // Starting a display can succeed even if the response is lost. Retain its
      // bot binding so a later bot cannot inherit an orphaned live desktop.
      persistProgress = true
      await this.runtime.startDesktop(sandbox, desktop.display)
      const held = desktop.control === 'user' && desktop.controlUntil && new Date(desktop.controlUntil).getTime() > Date.now()
      if (action === 'takeover') {
        if (held && desktop.controlledBy !== actor.userId) throw new ComputerError(409, 'Computer is already controlled')
        desktop.control = 'user'; desktop.controlledBy = actor.userId
        desktop.controlUntil = new Date(Date.now() + 5 * 60_000); desktop.epoch++
      } else if (action === 'handback') {
        if (held && desktop.controlledBy !== actor.userId) throw new ComputerError(409, 'Control is held by another user')
        desktop.control = 'agent'; desktop.controlledBy = null; desktop.controlUntil = null; desktop.epoch++
      } else if (mode === 'control') {
        if (!held || desktop.controlledBy !== actor.userId) throw new ComputerError(403, 'Take control first')
        desktop.controlUntil = new Date(Date.now() + 5 * 60_000)
      }
      const policy = (await client.query('SELECT permission,version FROM workspace_computer_policies WHERE "workspaceId"=$1', [actor.workspaceId])).rows[0]
      const lease = this.lease(desktop, policy?.permission !== 'deny', Number(policy?.version ?? 0))
      await client.query('UPDATE bot_desktops SET control=$2,"controlledBy"=$3,"controlUntil"=$4,epoch=$5 WHERE "botId"=$1', [botId, desktop.control, desktop.controlledBy, desktop.controlUntil, desktop.epoch])
      // Holding the Bot's desktop holds only work on that desktop, and no run executes there: every
      // run is claimed on its own thread machine (decision 0251), so a takeover pauses no run.
      // Handback still resumes a run that an earlier takeover paused.
      if (action === 'handback') {
        const resumed = await querySql<{ id: string }>(client, sql`
          UPDATE ${agentRuns} r SET status=COALESCE(r."resumeStatus",'running'),"resumeStatus"=NULL,"pauseReason"=NULL,"updatedAt"=now()
          FROM computer_run_bindings b WHERE b."runId"=r.id AND b."botId"=${botId} AND b."workspaceId"=${actor.workspaceId} AND b."ownerId"=${actor.userId}
          AND r."userId"=${actor.userId} AND r.status='paused' AND r."pauseReason"='human_control' RETURNING r.id`)
        for (const { id } of resumed.rows) { await runListChanged(client, id); await runChanged(client, id) }
      }
      persistProgress = true
      await this.runtime.syncDesktopLease(sandbox, lease)
      const result = action === 'viewer' || action === 'takeover'
        ? await this.runtime.viewerGrant(sandbox, lease, actor.userId, action === 'takeover' ? 'control' : mode) : null
      await computerChanged(client, this.pool, botId)
      await client.query('COMMIT')
      return result
    } catch (error) {
      if (persistProgress) {
        // Never roll back a generation already sent to the gateway: doing so
        // could revive an old control token on the next synchronization.
        // An expected authorization/conflict response is not a provider failure.
        if (!(error instanceof ComputerError)) await client.query('UPDATE cloud_machines SET state=$2 WHERE "workspaceId"=$1 AND "ownerId"=$3', [actor.workspaceId, 'error',actor.userId])
        await machineChanged(client, this.pool, actor.userId, actor.workspaceId)
        await client.query('COMMIT')
      } else await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }
}

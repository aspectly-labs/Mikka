import 'server-only'
import { lockSubagentEvents } from '@mikka/subagent-events/locking'
import { notifySubagentEvents } from '@/lib/computer/event-log'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { bots } from '@/lib/db/schema'
import { withPoolTransaction } from '../db/pool-transaction'
import { ensureCloudMachine } from '@/lib/computer/provision'
import { subagentEventSchema, type SubagentEvent } from '@mikka/protocol/subagent'
import { ComputerError } from '@/lib/computer/store'
import { connectComputer } from '@/lib/computer/e2b-provider'
import { maskFor } from '@/lib/secrets/runtime'
import { installSubagentRuntime, runtimeRequest, grant, endpointPath, type BrowserBinding } from './runtime'
import { wakeTokens, wakeWorkflowAfterCommit } from '@/lib/workflow-wake'
import { readRuntimeSettings } from '@/lib/settings/runtime'
const pgDialect = new PgDialect()
export type Actor = { userId: string; workspaceId: string }
export type Subagent = BrowserBinding & { task: string; status: SubagentEvent['data']['state']; step: string; needs: SubagentEvent['data']['needs']; targetId: string | null; activeActionId?: string | null; nextAttemptAt?: Date | null; activeSteps?: number; consecutiveFailures?: number }
const isTerminalSubagent = (status: string) => status === 'done' || status === 'failed' || status === 'stopped'

/** Queued web tasks wait for a slot; wake them to try again (their workflow re-checks). */
async function wakeQueuedSubagents(client: Pick<Pool, 'query'>, ownerId: string, workspaceId: string) {
  const { subagentMaxConcurrent: limit } = await readRuntimeSettings(client, ['subagentMaxConcurrent'], { userId: ownerId, workspaceId })
  const { rows } = await client.query<{ id: string }>(`SELECT id FROM bot_subagents WHERE "ownerId"=$1 AND "workspaceId"=$2 AND status='queued' ORDER BY "createdAt" LIMIT $3`, [ownerId, workspaceId, limit.value])
  for (const { id } of rows) wakeWorkflowAfterCommit(client, wakeTokens.subagent(id))
}
export class SubagentStore {
  /** `wakeSelf: false` for the task's own workflow, which re-reads its row after each step anyway. */
  constructor(private pool: Pool, private readonly options: { wakeSelf?: boolean } = {}) {}
  async get(actor: Actor, botId: string, id: string, client: Pool | PoolClient = this.pool): Promise<Subagent> {
    const row = (await client.query<Subagent>('SELECT * FROM bot_subagents WHERE id=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "botId"=$4', [id, actor.userId, actor.workspaceId, botId])).rows[0]
    if (!row) throw new ComputerError(404, 'Subagent unavailable')
    return row
  }
  async createWithReceipt(actor: Actor, botId: string, task: string, id: string = randomUUID()): Promise<{ row: Subagent; created: boolean }> {
    const botQuery = pgDialect.sqlToQuery(sql`SELECT id FROM ${bots} WHERE id=${botId} AND "ownerId"=${actor.userId} AND "workspaceId"=${actor.workspaceId}`)
    const bot = (await this.pool.query<{ id: string }>(botQuery.sql, botQuery.params)).rows[0]
    if (!bot) throw new ComputerError(404, 'Bot unavailable')
    const inserted = (await this.pool.query<Subagent>(
      `INSERT INTO bot_subagents (id,"ownerId","workspaceId","botId",task) VALUES ($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING RETURNING *`,
      [id, actor.userId, actor.workspaceId, botId, task],
    )).rows[0]
    if (inserted) return { row: inserted, created: true }
    const row = await this.get(actor, botId, id)
    if (row.task !== task) throw new ComputerError(409, 'Web task request changed')
    return { row, created: false }
  }
  async create(actor: Actor, botId: string, task: string, id: string = randomUUID()) {
    return (await this.createWithReceipt(actor, botId, task, id)).row
  }
  private async publish(client: PoolClient, row: Subagent) {
    // 4e2 item 4: subagent_events are persisted and streamed; mask step/needs/task with the workspace's secret set.
    const event = await maskFor({ workspaceId: row.workspaceId, ownerId: row.ownerId }, subagentEventSchema.parse({ type: 'data-subagent', data: { botId: row.botId, subagentId: row.id, task: row.task, state: row.status, step: row.step, needs: row.needs } }))
    await lockSubagentEvents(client, { ownerId: row.ownerId, workspaceId: row.workspaceId })
    await client.query('INSERT INTO subagent_events ("ownerId","workspaceId","botId","subagentId",event) VALUES ($1,$2,$3,$4,$5)', [row.ownerId, row.workspaceId, row.botId, row.id, JSON.stringify(event)])
    // Its workflow waits on this change instead of re-reading every 30 s (#1212).
    if (this.options.wakeSelf !== false) wakeWorkflowAfterCommit(client, wakeTokens.subagent(row.id))
    // An ended task frees one of the owner's configured browser slots for the next queued one.
    if (isTerminalSubagent(row.status)) await wakeQueuedSubagents(client, row.ownerId, row.workspaceId)
    return event
  }
  async start(actor: Actor, botId: string, id: string) {
    const leaseId = randomUUID()
    let row!: Subagent
    const claimed = await withPoolTransaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`subagents:${actor.workspaceId}:${actor.userId}`])
      row = await this.get(actor, botId, id, client)
      if (row.status !== 'queued') return { done: row }
      const permission = (await client.query('SELECT permission FROM workspace_computer_policies WHERE "workspaceId"=$1', [actor.workspaceId])).rows[0]?.permission
      if (permission && !['allow', 'ask', 'deny'].includes(permission)) throw new ComputerError(503, 'Computer policy unavailable')
      if (permission === 'deny') {
        const denied = (await client.query<Subagent>(`UPDATE bot_subagents SET status='failed',step='Computer use is denied',"endedAt"=now(),"startLeaseId"=NULL,"startLeaseUntil"=NULL WHERE id=$1 AND status='queued' RETURNING *`, [id])).rows[0]
        if (denied) await this.publish(client, denied)
        return { done: denied ?? await this.get(actor, botId, id, client), notify: Boolean(denied) }
      }
      const count = Number((await client.query(`SELECT count(*) AS n FROM bot_subagents WHERE "workspaceId"=$1 AND "ownerId"=$2 AND (status IN ('running','needs_you') OR (status='queued' AND "startLeaseUntil">now()))`, [actor.workspaceId, actor.userId])).rows[0].n)
      const older = await client.query(`SELECT 1 FROM bot_subagents WHERE "workspaceId"=$1 AND "ownerId"=$2 AND status='queued' AND ("startLeaseUntil" IS NULL OR "startLeaseUntil"<=now()) AND "createdAt"<(SELECT "createdAt" FROM bot_subagents WHERE id=$3) LIMIT 1`, [actor.workspaceId, actor.userId, id])
      const { subagentMaxConcurrent: limit } = await readRuntimeSettings(client, ['subagentMaxConcurrent'], actor)
      if (count >= limit.value || older.rowCount) return { done: row }
      const leased = await client.query(`UPDATE bot_subagents SET "startLeaseId"=$2,"startLeaseUntil"=now()+interval '3 minutes' WHERE id=$1 AND status='queued' AND ("startLeaseUntil" IS NULL OR "startLeaseUntil"<=now()) RETURNING id`, [id, leaseId])
      return leased.rowCount ? null : { done: row }
    })
    if (claimed) {
      if (claimed.notify) notifySubagentEvents({ ownerId: actor.userId, workspaceId: actor.workspaceId })
      return claimed.done
    }
    try {
      const sandbox = await ensureCloudMachine(this.pool, actor)
      if (!sandbox) {
        await this.pool.query('UPDATE bot_subagents SET "startLeaseId"=NULL,"startLeaseUntil"=NULL WHERE id=$1 AND "startLeaseId"=$2', [id, leaseId])
        return this.get(actor, botId, id)
      }
      await installSubagentRuntime(sandbox, actor.userId)
      const result = await runtimeRequest(sandbox.sandboxId, row, '/start', {})
      const changed = await withPoolTransaction(this.pool, async tx => {
        const next = (await tx.query<Subagent>(`UPDATE bot_subagents SET status='running',"targetId"=$2,step='running',"startLeaseId"=NULL,"startLeaseUntil"=NULL WHERE id=$1 AND status='queued' AND "startLeaseId"=$3 RETURNING *`, [id, result.targetId, leaseId])).rows[0]
        if (next) await this.publish(tx, next)
        return next
      })
      if (changed) notifySubagentEvents({ ownerId: actor.userId, workspaceId: actor.workspaceId })
      else {
        const current = await this.get(actor, botId, id)
        // A successor's lease may have published the same browser already.
        // Only a terminal task justifies tearing down the shared task target.
        if (isTerminalSubagent(current.status)) await runtimeRequest(sandbox.sandboxId, row, '/stop', {})
      }
      return changed ?? await this.get(actor, botId, id)
    } catch (error) {
      await this.pool.query('UPDATE bot_subagents SET "startLeaseId"=NULL,"startLeaseUntil"=NULL WHERE id=$1 AND "startLeaseId"=$2', [id, leaseId])
      throw error
    }
  }
  async update(
    actor: Actor, botId: string, id: string, status: Subagent['status'], rawStep: string, rawNeeds?: Subagent['needs'],
    options?: { expectedActionId?: string; ignoreMissing?: false },
  ): Promise<Subagent>
  async update(
    actor: Actor, botId: string, id: string, status: Subagent['status'], rawStep: string, rawNeeds: Subagent['needs'],
    options: { expectedActionId?: string; ignoreMissing: true },
  ): Promise<Subagent | undefined>
  async update(
    actor: Actor, botId: string, id: string, status: Subagent['status'], rawStep: string, rawNeeds: Subagent['needs'] = null,
    options?: { expectedActionId?: string; ignoreMissing?: boolean },
  ): Promise<Subagent | undefined> {
    // 4e2 item 4: step / needs come from the visual model and page; bot_subagents keeps them masked.
    const { step, needs } = await maskFor({ workspaceId: actor.workspaceId, ownerId: actor.userId }, { step: rawStep, needs: rawNeeds })
    const changed = await withPoolTransaction(this.pool, async client => {
      const row = (await client.query<Subagent>(`UPDATE bot_subagents SET status=$5,step=$6,needs=$7,"activeActionId"=CASE WHEN $5 IN ('running','done','failed','stopped') THEN NULL ELSE "activeActionId" END,"endedAt"=CASE WHEN $5 IN ('done','failed','stopped') THEN now() ELSE NULL END
        WHERE id=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "botId"=$4 AND (status IN ('running','needs_you') OR (status='queued' AND $5 IN ('failed','stopped')))
          AND ($8::uuid IS NULL OR "activeActionId"=$8) RETURNING *`, [id, actor.userId, actor.workspaceId, botId, status, step.slice(0, 500), needs ? JSON.stringify(needs) : null, options?.expectedActionId ?? null])).rows[0]
      if (row) {
        if (isTerminalSubagent(status)) await client.query(`UPDATE suggestion_executions SET status=$2,"endedAt"=now() WHERE "subagentId"=$1`, [id, status])
        await this.publish(client, row)
      }
      return row
    })
    if (changed) notifySubagentEvents({ ownerId: actor.userId, workspaceId: actor.workspaceId })
    if (changed && isTerminalSubagent(status)) await this.cleanup(actor, botId, id)
    return changed ?? (options?.ignoreMissing ? undefined : await this.get(actor, botId, id))
  }
  private async sandboxId(actor: Actor): Promise<string | undefined> {
    return (await this.pool.query<{ sandboxId: string | null }>('SELECT "sandboxId" FROM cloud_machines WHERE "workspaceId"=$1 AND "ownerId"=$2', [actor.workspaceId, actor.userId])).rows[0]?.sandboxId ?? undefined
  }
  async cleanup(actor: Actor, botId: string, id: string) {
    const [row, sandboxId] = await Promise.all([this.get(actor, botId, id), this.sandboxId(actor)])
    if (sandboxId) await runtimeRequest(sandboxId, row, '/stop', {})
  }
  async machine(actor: Actor, botId: string, id: string) {
    const [row, sandboxId] = await Promise.all([this.get(actor, botId, id), this.sandboxId(actor)])
    if (!sandboxId) throw new ComputerError(409, 'Browser unavailable')
    return { row, sandboxId }
  }
  async viewer(actor: Actor, botId: string, id: string) {
    const { row, sandboxId } = await this.machine(actor, botId, id)
    if (!['running', 'needs_you'].includes(row.status)) throw new ComputerError(409, 'Browser unavailable')
    const capability = await grant(await connectComputer(actor.workspaceId, sandboxId), row, 'view')
    return { url: endpointPath(capability.endpoint, '/viewer').replace('https:', 'wss:'), expiresAt: new Date(capability.expiresAt).toISOString() }
  }
  async stop(actor: Actor, botId: string, id: string) {
    const row = await this.get(actor, botId, id)
    if (isTerminalSubagent(row.status)) return row
    if (row.status === 'queued') {
      const stopped = await withPoolTransaction(this.pool, async client => {
        const next = (await client.query<Subagent>(`UPDATE bot_subagents SET status='stopped',step='stopped',"endedAt"=now() WHERE id=$1 AND status='queued' RETURNING *`, [id])).rows[0]
        if (next) await this.publish(client, next)
        return next
      })
      if (stopped) { notifySubagentEvents({ ownerId: actor.userId, workspaceId: actor.workspaceId }); return stopped }
    }
    const machine = await this.machine(actor, botId, id)
    // Cleanup first; failures remain retryable and must not claim a stop succeeded.
    await runtimeRequest(machine.sandboxId, machine.row, '/stop', {})
    return this.update(actor, botId, id, 'stopped', 'stopped')
  }
  async action(actor: Actor, botId: string, id: string, action: Record<string, unknown>) {
    const { row, sandboxId } = await this.machine(actor, botId, id)
    if (row.status !== 'running') throw new ComputerError(409, 'Subagent is waiting or stopped')
    return runtimeRequest(sandboxId, row, '/action', action)
  }
}

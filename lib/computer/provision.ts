import 'server-only'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '@/lib/db/schema'
import {
  computerGone,
  computerWorkerSha,
  connectComputer,
  createComputer,
  installComputerRuntime,
  killComputer,
  observeComputerWorker,
} from './e2b-provider'
import { connectForCommitEffects } from '../db/commit-effects'
import { machineChanged, machineCommitted } from '@/lib/live/computer-state'
import { armDueTimerSoon } from '@/lib/due-timer'
import { isCloudEdition } from '@/lib/edition'
import { ownE2BKeySql } from '@/lib/secrets/e2b-owner-sql'
import { canReplaceLegacyBotOperation, e2bCanReplaceOperation } from '@/lib/cloud-computer/e2b-compute-billing'
import { isTimestampLive } from '@/lib/cloud-computer/machine-types'
import { E2BKeyError } from '@/lib/secrets/flag'
import { readEnv } from '@/lib/env/server'

const defaultProvider = {
  computerGone,
  computerWorkerSha,
  connectComputer,
  createComputer,
  installComputerRuntime,
  killComputer,
  observeComputerWorker,
}

type Actor={userId:string;workspaceId:string}
type Runtime=Pick<typeof defaultProvider,'createComputer'|'connectComputer'|'installComputerRuntime'>&Partial<Pick<typeof defaultProvider,'computerGone'|'computerWorkerSha'|'killComputer'|'observeComputerWorker'>>
// Runs that live on the machine's worker; a run still queued starts on whichever worker is there.
const LIVE_RUNS=['preparing','running','paused','waiting_input','finishing']
/** Reserve an owned machine durably, release SQL locks, then call the provider.
 * Provider idempotency uses the persisted operationId across process loss.
 * The provision lease is not the daemon/worker lease or a permission grant. */
export async function ensureCloudMachine(pool:Pool,actor:Actor,runtime:Runtime=defaultProvider) {
  const { taskMachinePlanLimit } = await import('@/lib/cloud-computer/task-provider-admission')
  if (await taskMachinePlanLimit(actor.workspaceId) === null) {
    const { ComputerError } = await import('./store')
    throw new ComputerError(409, 'Task machine size is unavailable on this workspace plan.')
  }
  const { rows: [key] } = await pool.query<{ configured: boolean }>(`SELECT ${ownE2BKeySql('$1::text')} AS configured`, [actor.userId])
  if (!key.configured) throw new E2BKeyError('e2b_key_missing')
  const client=await connectForCommitEffects(pool),leaseId=randomUUID()
  let machine:{sandboxId:string|null;operationId:string;runtimeReady:boolean;state:string}|undefined
  try {
    await client.query('BEGIN')
    await client.query('INSERT INTO cloud_machines("workspaceId","ownerId","operationId") VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[actor.workspaceId,actor.userId,randomUUID()])
    const row=(await client.query(`SELECT * FROM cloud_machines WHERE "workspaceId"=$1 AND "ownerId"=$2 FOR UPDATE`,[actor.workspaceId,actor.userId])).rows[0]
    if(isTimestampLive(row.provisionLeaseUntil)) {await client.query('COMMIT');return null}
    if (!row.sandboxId && (await e2bCanReplaceOperation(client, actor.userId, row.operationId) ||
      await canReplaceLegacyBotOperation(client, actor.userId, row.operationId))) {
      row.operationId = randomUUID()
      await client.query('UPDATE cloud_machines SET "operationId"=$3 WHERE "workspaceId"=$1 AND "ownerId"=$2',
        [actor.workspaceId, actor.userId, row.operationId])
    }
    machine=row
    await client.query(`UPDATE cloud_machines SET "provisionLeaseId"=$3,"provisionLeaseUntil"=now()+interval '3 minutes',state='waking',"errorCode"=NULL WHERE "workspaceId"=$1 AND "ownerId"=$2`,[actor.workspaceId,actor.userId,leaseId])
    await machineChanged(client, pool, actor.userId, actor.workspaceId)
    await client.query('COMMIT')
  } catch(error) {await client.query('ROLLBACK');throw error} finally {client.release()}
  if(!machine) throw new Error('Owned cloud machine unavailable')
  if (isCloudEdition() && !machine.sandboxId) armDueTimerSoon('run-recovery')
  try {
    const observed = machine.sandboxId ? await runtime.observeComputerWorker?.(actor.workspaceId, machine.sandboxId) : undefined
    const retireBeforeWake = observed === 'stale' && runtime.killComputer && await desktopIdle(pool, actor)
    let sandbox = machine.sandboxId && observed !== 'gone' && !retireBeforeWake
      ? await runtime.connectComputer(actor.workspaceId, machine.sandboxId).catch(error => {
        if (runtime.computerGone?.(error)) return null
        throw error
      }) : null
    // An unverifiable hosted desktop can use its purchased interval. A
    // subsequent observation of its running worker can safely retire it.
    if (machine.sandboxId && (!sandbox || (observed === undefined || !isCloudEdition()) && await stale(pool, actor, sandbox, runtime))) {
      // Gone at E2B, or built from a worker commit production no longer runs (every template
      // release): start over on the current template. The old desktop and files go with it.
      if (sandbox || retireBeforeWake) await runtime.killComputer?.(actor.workspaceId, machine.sandboxId)
      const operationId=randomUUID()
      const replaced=await pool.query(`UPDATE cloud_machines SET "sandboxId"=NULL,"runtimeReady"=false,"operationId"=$5 WHERE "workspaceId"=$1 AND "ownerId"=$2 AND "provisionLeaseId"=$3 AND "sandboxId"=$4`,[actor.workspaceId,actor.userId,leaseId,machine.sandboxId,operationId])
      if(!replaced.rowCount) return null
      machine={...machine,sandboxId:null,operationId,runtimeReady:false}
      sandbox=null
    }
    sandbox??=await runtime.createComputer(actor.workspaceId,machine.operationId)
    if (!machine.runtimeReady || machine.sandboxId !== sandbox.sandboxId) {
      // Persist a new allocation across installation failure. Before installing,
      // confirm the reservation still belongs to this attempt.
      const recorded = await pool.query(`UPDATE cloud_machines SET "sandboxId"=$3
        WHERE "workspaceId"=$1 AND "ownerId"=$2 AND "operationId"=$4 AND ("sandboxId" IS NULL OR "sandboxId"=$3)
        RETURNING "provisionLeaseId"`, [actor.workspaceId, actor.userId, sandbox.sandboxId, machine.operationId])
      if (recorded.rows[0]?.provisionLeaseId !== leaseId) return null
      if (!machine.runtimeReady) await runtime.installComputerRuntime(sandbox)
    }
    const completed=await pool.query(`UPDATE cloud_machines SET state='running',"errorCode"=NULL,"runtimeReady"=true,"lastActiveAt"=now(),"provisionLeaseId"=NULL,"provisionLeaseUntil"=NULL WHERE "workspaceId"=$1 AND "ownerId"=$2 AND "provisionLeaseId"=$3 AND "sandboxId"=$4 RETURNING "sandboxId"`,[actor.workspaceId,actor.userId,leaseId,sandbox.sandboxId])
    if (completed.rowCount) await machineCommitted(pool, actor.userId, actor.workspaceId)
    // A running machine is checked with E2B once idle for an hour (#1212).
    if (completed.rowCount) armDueTimerSoon('run-recovery')
    return completed.rowCount?sandbox:null
  } catch(error) {
    const missing = error instanceof E2BKeyError && error.code === 'e2b_key_missing'
    const failed = await pool.query(`UPDATE cloud_machines SET state=$4,"errorCode"=$5,"provisionLeaseId"=NULL,"provisionLeaseUntil"=NULL WHERE "workspaceId"=$1 AND "ownerId"=$2 AND "provisionLeaseId"=$3`,[actor.workspaceId,actor.userId,leaseId,missing ? machine.state : 'error',missing ? null : provisionErrorCode(error)])
    if (failed.rowCount) {
      await machineCommitted(pool, actor.userId, actor.workspaceId)
      if (isCloudEdition() && !machine.sandboxId) armDueTimerSoon('run-recovery')
    }
    throw error
  }
}

function provisionErrorCode(error: unknown) {
  const { code, name } = (error && typeof error === 'object' ? error : {}) as { code?: unknown; name?: unknown }
  if (typeof code === 'string' && /^[a-zA-Z0-9_]{1,64}$/.test(code)) return code
  return typeof name === 'string' && name !== 'Error' && /^\w{1,64}$/.test(name) ? name : 'provision_failed'
}

/** Built from another worker commit, and no live run is using its worker. */
async function stale(pool:Pool,actor:Actor,sandbox:Awaited<ReturnType<Runtime['connectComputer']>>,runtime:Runtime) {
  const expected=readEnv('MIKKA_CLOUD_WORKER_SHA')
  if(!expected||!runtime.computerWorkerSha||!runtime.killComputer) return false
  if(await runtime.computerWorkerSha(sandbox)===expected) return false
  return desktopIdle(pool, actor)
}

async function desktopIdle(pool: Pool, actor: Actor) {
  const stmt = new PgDialect().sqlToQuery(sql`SELECT 1 FROM ${agentRuns} r WHERE r."userId"=${actor.userId} AND r.status=ANY(${sql.param([...LIVE_RUNS])}::text[]) AND (
    r."deviceId"=(SELECT "deviceId" FROM cloud_machines WHERE "workspaceId"=${actor.workspaceId} AND "ownerId"=${actor.userId})
    OR EXISTS(SELECT 1 FROM computer_run_bindings b WHERE b."runId"=r.id AND b."ownerId"=${actor.userId} AND b."workspaceId"=${actor.workspaceId} AND NOT EXISTS(SELECT 1 FROM thread_machines t WHERE t."runId"=r.id))) LIMIT 1`)
  const live = await pool.query(stmt.sql, stmt.params)
  return !live.rowCount
}

import 'server-only'
import { randomUUID } from 'node:crypto'
import type { DeviceForemanRequest } from '@mikka/protocol/device'
import type { ThreadForemanInput } from '@mikka/protocol/eve-foreman'
import { ActionFailureError } from '../action-error'
import { pool } from '../db'
import { writeTransaction } from '../operations/write-transaction'
import { requireTaskWorkspace } from '../task-workspace'
import { cancelPendingTurn, finishForemanTurn } from './foreman-runtime'

type Actor = { ownerId: string; deviceId: string; tokenId: string }
type RequestFor<A> = Extract<DeviceForemanRequest,{action:A}>
type Job = ThreadForemanInput & { leaseId: string; message: string; model: string }

// The authorising server is the only queue. The device supplies capability
// names, never a URL, an account id or a destination for another device.
async function configure({ ownerId,deviceId }:Actor, { model,models }:RequestFor<'configure'>) {
  return writeTransaction(pool,async client=>{
    const {rowCount}=await client.query(`SELECT 1 FROM devices WHERE id=$1 AND "ownerId"=$2
      AND kind='local' AND "removedAt" IS NULL AND (enabled OR $3::boolean) FOR UPDATE`,[deviceId,ownerId,!model])
    if(!rowCount) throw new ActionFailureError('executionPlaceInvalid')
    const allowed = model ? models ?? [model] : []
    const pending=await client.query<ThreadForemanInput>(`SELECT workspace_id AS "workspaceId", thread_id AS "threadId",
        attempt_id AS "attemptId" FROM factory_thread_turns WHERE owner_id=$1 AND execution_device_id=$2
        AND outcome IS NULL AND NOT (runtime->>'model'=ANY($3::text[])) ORDER BY attempt_id FOR UPDATE`,
      [ownerId,deviceId,allowed])
    for (const turn of pending.rows)
      await cancelPendingTurn(client,ownerId,turn.workspaceId,turn.threadId,turn.attemptId)
    if(!model) {
      await client.query('DELETE FROM device_foremen WHERE device_id=$1 AND owner_id=$2',[deviceId,ownerId])
      return {configured:false}
    }
    const changed=await client.query(`INSERT INTO device_foremen(device_id,owner_id,model,models) VALUES ($1,$2,$3,$4)
      ON CONFLICT(device_id) DO UPDATE SET model=EXCLUDED.model,models=EXCLUDED.models,
        configured_at=clock_timestamp(),seen_at=clock_timestamp() WHERE device_foremen.owner_id=EXCLUDED.owner_id`,
      [deviceId,ownerId,model,allowed])
    if(!changed.rowCount) throw new ActionFailureError('executionPlaceInvalid')
    await client.query(`DELETE FROM bot_device_models WHERE owner_id=$1 AND device_id=$2 AND NOT (model=ANY($3::text[]))`,
      [ownerId,deviceId,allowed])
    return {configured:true}
  })
}

async function claim({ownerId,deviceId,tokenId}:Actor) {
  return writeTransaction(pool,async client=>{
    await client.query(`UPDATE device_foremen SET seen_at=clock_timestamp()
      WHERE device_id=$1 AND owner_id=$2 AND seen_at<clock_timestamp()-interval '15 seconds'`,[deviceId,ownerId])
    const {rows:[job]}=await client.query<Job>(`WITH candidate AS (
      SELECT f.attempt_id FROM factory_thread_turns f
      JOIN device_foremen p ON p.device_id=f.execution_device_id AND p.owner_id=f.owner_id AND f.runtime->>'model'=ANY(p.models)
      JOIN devices d ON d.id=p.device_id AND d."ownerId"=p.owner_id AND d.kind='local' AND d.enabled AND d."removedAt" IS NULL
      JOIN threads t ON t.id=f.thread_id AND t.owner_id=f.owner_id AND t.workspace_id=f.workspace_id
        AND t.bot_id=f.bot_id AND t.environment_id=f.environment_id AND t.archived_at IS NULL
      JOIN bots b ON b.id=f.bot_id AND b."ownerId"=f.owner_id AND b."workspaceId"=f.workspace_id
        AND b."environmentId"=f.environment_id AND b."archivedAt" IS NULL
      JOIN factory_tasks ft ON ft."attemptId"=f.attempt_id AND ft."userId"=f.owner_id AND ft."botId"=f.bot_id
        AND ft."workspaceId"=f.workspace_id AND ft."threadId"=f.thread_id AND ft.reason='foreman' AND ft.status='running'
      WHERE f.execution_device_id=$1 AND f.owner_id=$2 AND f.outcome IS NULL AND f.stop_requested_at IS NULL
        AND (f.lease_until IS NULL OR f.lease_until<=clock_timestamp())
      ORDER BY f.created_at LIMIT 1 FOR UPDATE OF f SKIP LOCKED)
      UPDATE factory_thread_turns f SET session_id=$3,lease_token_id=$4,lease_until=clock_timestamp()+interval '45 seconds'
        FROM candidate c WHERE c.attempt_id=f.attempt_id
      RETURNING f.attempt_id AS "attemptId", f.thread_id AS "threadId", f.workspace_id AS "workspaceId",
        f.owner_id AS "ownerId", f.bot_id AS "botId", f.message, f.runtime->>'model' AS model,f.session_id AS "leaseId"`,
      [deviceId,ownerId,randomUUID(),tokenId])
    if(job) await requireTaskWorkspace(ownerId,job.workspaceId)
    return {job:job ?? null}
  })
}

async function lease(actor:Actor,request: RequestFor<'finish'|'check'>) {
  const {ownerId,deviceId,tokenId}=actor
  const {attemptId,leaseId}=request
  const {rows:[row]}=await pool.query<ThreadForemanInput & {done:boolean; stopped:boolean}>(`
    SELECT f.thread_id AS "threadId", f.bot_id AS "botId", f.workspace_id AS "workspaceId",
      f.stop_requested_at IS NOT NULL AS stopped, f.outcome IS NOT NULL AS done
    FROM factory_thread_turns f
    JOIN device_foremen p ON p.device_id=f.execution_device_id AND p.owner_id=f.owner_id
    JOIN devices d ON d.id=p.device_id AND d."ownerId"=p.owner_id AND d.enabled AND d."removedAt" IS NULL
    WHERE f.execution_device_id=$1 AND f.owner_id=$2 AND f.attempt_id=$3 AND f.session_id=$4
      AND f.lease_token_id=$5 AND (f.outcome IS NOT NULL OR f.lease_until>clock_timestamp())`,
    [deviceId,ownerId,attemptId,leaseId,tokenId])
  if(!row||row.stopped) return false
  await requireTaskWorkspace(ownerId,row.workspaceId)
  if(request.action==='finish') {
    if(!row.done) await finishForemanTurn({ownerId,attemptId,threadId:row.threadId,workspaceId:row.workspaceId,botId:row.botId},
      leaseId,request.result,{deviceId,tokenId})
    return true
  }
  if(row.done)return false
  const renewed=await pool.query(`WITH heartbeat AS (
    UPDATE device_foremen SET seen_at=clock_timestamp() WHERE device_id=$1 AND owner_id=$2 RETURNING models)
    UPDATE factory_thread_turns f SET lease_until=clock_timestamp()+interval '45 seconds' FROM heartbeat h
    WHERE f.execution_device_id=$1 AND f.owner_id=$2 AND f.attempt_id=$3 AND f.session_id=$4
      AND f.lease_token_id=$5 AND f.lease_until>clock_timestamp() AND f.outcome IS NULL
      AND f.stop_requested_at IS NULL AND f.runtime->>'model'=ANY(h.models)`,[deviceId,ownerId,attemptId,leaseId,tokenId])
  return renewed.rowCount===1
}

export async function relayForeman(actor: Actor,request:DeviceForemanRequest) {
  try {
    switch(request.action) {
      case 'configure': return await configure(actor,request)
      case 'next': return await claim(actor)
      case 'check': return {active:await lease(actor,request)}
      case 'finish': return {accepted:await lease(actor,request)}
    }
  } catch (error) {
    if (!(error instanceof ActionFailureError)) throw error
    if (request.action==='finish') return {accepted:false}
    if (request.action==='check') return {active:false}
    if (request.action==='next') return {job:null}
    throw error
  }
}

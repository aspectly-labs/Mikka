import { readProjectedTelegramOutcome } from '@/lib/tenant-data/bot-ownership'
import 'server-only'
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import type { TurnOutcome } from 'eve/events'
import { telegramReplyTarget, type TelegramReplyTarget } from '../coordinator-events'
import { failureLine } from '../coordinator/refusal-line'
import { QUIET_REPLY } from '../attention/handoff'
import { readIssueMetadata } from '../issue-metadata'
import { splitTelegramText } from '../telegram/messages'
import type { EveScope } from './scope'
import { eveStreamId } from './projection'
import { auditFailureSummary } from '../audit/failure'
import { SpanStatusCode, trace } from '@opentelemetry/api'

type Query = Pick<Pool, 'query'>
interface EveOutcomeDelivery { sessionId:string; turnId:string; outcome:TurnOutcome }
interface StoredOutcome {
  sourceId:string; telegram:unknown; issueId:string|null
  message:Record<string,unknown>; issueOwner:string|null
  issueWorkspace:string|null; ownershipState:string|null; issueContent:Parameters<typeof readIssueMetadata>[0]
}
interface DeliveryServices {
  telegram(threadId:string,text:string):Promise<void>
  safe(ownerId:string,text:string):Promise<void>
}
const defaults:DeliveryServices = {
  async telegram(threadId,text) { await (await import('../telegram/client')).postTelegramText(threadId,text) },
  async safe(ownerId,text) { await (await import('../credentials/chat-guard')).assertCredentialSafeChat(ownerId,text) },
}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const textOf=(message:Record<string,unknown>)=>typeof message.content==='string' ? message.content : Array.isArray(message.content)
  ? message.content.flatMap(part=>part&&typeof part==='object'&&part.type==='text'&&typeof part.text==='string'?[part.text]:[]).join('\n') : ''
const noReply=(message:Record<string,unknown>)=>Array.isArray(message.content)&&message.content.some(part=>part&&typeof part==='object'&&part.type==='tool-call'&&part.toolName==='no_reply')

// Only constraints from 20261112030500_eve_outcome_deliveries.sql. Arbitrary
// PostgreSQL identifiers can contain private data and never leave the process.
const receiptConstraints=new Set([
  'eve_outcome_deliveries_pkey','eve_outcome_deliveries_session_id_fkey',
  'eve_outcome_deliveries_owner_id_fkey','eve_outcome_deliveries_bot_id_fkey',
  'eve_outcome_deliveries_source_event_id_fkey','eve_outcome_deliveries_kind_check',
  'eve_outcome_deliveries_chunk_index_check','eve_outcome_deliveries_status_check',
])
function recordReceiptFailure(error:unknown,phase:'claim'|'finish') {
  const failure=auditFailureSummary(error)
  const span=trace.getActiveSpan()
  span?.setAttributes({'error.type':failure.name,'mikka.eve.receipt_phase':phase,
    ...(failure.code&&/^[0-9A-Z]{5}$/.test(failure.code)?{'mikka.error.code':failure.code}:{}),
    ...(failure.constraint&&receiptConstraints.has(failure.constraint)?{'mikka.error.detail':failure.constraint}:{}),
  })
  span?.setStatus({code:SpanStatusCode.ERROR})
}

/** Telegram replies consume a committed native root projection, never run
 * an Agent or claim a Coordinator lease. Provider calls have no portable
 * idempotency key: dispatch is recorded first and an uncertain call stays final. */
export function createEveOutcomeDelivery(app:Query,workspace:Query,overrides:Partial<DeliveryServices>={}) {
  const services={...defaults,...overrides}
  async function load(scope:EveScope,input:EveOutcomeDelivery) {
    if(scope.surface!=='web')return null
    const {rows:[row]}=await readProjectedTelegramOutcome<StoredOutcome>(app,scope,input,eveStreamId(input.sessionId,input.turnId))
    if(!row)return null
    const storedOutcome=row.message.mikkaStopped===true?'cancelled':typeof row.message.mikkaFailure==='string'?'failed':'completed'
    if(storedOutcome!==input.outcome)return null
    const target=telegramReplyTarget(row.telegram)
    if(!target)return null
    const {rowCount}=await workspace.query(`SELECT 1 FROM mikka_workspaces w
      JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m."userId"=$1 AND m.status='active'
      WHERE w.id=$2 AND w.kind='personal' AND w."userId"=$1`,[scope.ownerId,scope.workspaceId])
    return rowCount?{...row,target}:null
  }
  async function telegramAllowed(scope:EveScope,source:StoredOutcome,target:TelegramReplyTarget) {
    if(source.issueId&&(!source.issueOwner||source.ownershipState!=='bound'||source.issueWorkspace!==scope.workspaceId||readIssueMetadata(source.issueContent).deletedAt))return false
    const {rowCount}=await app.query(`SELECT 1 FROM telegram_links l JOIN telegram_conversations c ON c."userId"=l."userId"
      WHERE l."userId"=$1 AND l."telegramUserId"=$2 AND c."threadId"=$3`,[scope.ownerId,target.telegramUserId,target.threadId])
    return Boolean(rowCount)
  }
  async function claim(scope:EveScope,input:EveOutcomeDelivery,source:StoredOutcome,targetKey:string,index:number,body:string) {
    const requestDigest=digest([scope.ownerId,scope.botId,scope.workspaceId,source.sourceId,input.outcome,'telegram',targetKey,index,body])
    const values=[input.sessionId,input.turnId,'telegram',targetKey,index,scope.ownerId,scope.botId,scope.workspaceId,source.sourceId,requestDigest]
    const inserted=await app.query(`INSERT INTO eve_outcome_deliveries(session_id,turn_id,kind,target_key,chunk_index,owner_id,bot_id,workspace_id,source_event_id,request_digest,status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'dispatching') ON CONFLICT DO NOTHING RETURNING status`,values)
      .catch(error=>{recordReceiptFailure(error,'claim');throw error})
    if(inserted.rowCount)return 'dispatch' as const
    const {rows:[prior]}=await app.query<{request_digest:string;status:string}>(`SELECT request_digest,status FROM eve_outcome_deliveries
      WHERE session_id=$1 AND turn_id=$2 AND kind=$3 AND target_key=$4 AND chunk_index=$5`,values.slice(0,5))
    if(!prior||prior.request_digest!==requestDigest)throw new Error('operationBindingConflict')
    return prior.status==='completed'?'completed' as const:'uncertain' as const
  }
  async function finish(input:EveOutcomeDelivery,target:string,index:number,status:'completed'|'unknown') {
    await app.query(`UPDATE eve_outcome_deliveries SET status=$5,finished_at=now() WHERE session_id=$1 AND turn_id=$2 AND kind='telegram' AND target_key=$3 AND chunk_index=$4 AND status='dispatching'`,[input.sessionId,input.turnId,target,index,status])
      .catch(error=>{recordReceiptFailure(error,'finish');throw error})
  }
  return async function deliver(scope:EveScope,input:EveOutcomeDelivery):Promise<void> {
    if(input.outcome==='cancelled')return
    const source=await load(scope,input)
    if(!source)return
    const text=textOf(source.message)
    if(noReply(source.message)||text.trim()===QUIET_REPLY)return
    const failure=input.outcome==='failed'?failureLine(typeof source.message.mikkaFailure==='string'?source.message.mikkaFailure:null):null
    if(input.outcome==='failed'&&!failure)return
    const reply=failure??text
    if(!reply.trim())return
    await services.safe(scope.ownerId,reply)
    const {target}=source
    const targetKey=digest([target.threadId,target.telegramUserId])
    for(const [index,chunk] of splitTelegramText(reply).entries()) {
      const current=await load(scope,input)
      if(!current||current.sourceId!==source.sourceId||!await telegramAllowed(scope,current,target))return
      const claimed=await claim(scope,input,source,targetKey,index,chunk)
      if(claimed==='uncertain')return
      if(claimed==='completed')continue
      try { await services.telegram(target.threadId,chunk) }
      catch(error) {
        await finish(input,targetKey,index,'unknown')
        console.error('Native outcome delivery unavailable',{channel:'telegram',name:error instanceof Error?error.name:'unknown'})
        return
      }
      await finish(input,targetKey,index,'completed')
    }
  }
}

/** Called on the app host after committing a root's compatibility projection. */
export async function deliverEveOutcome(scope:EveScope,input:EveOutcomeDelivery) {
  const [{pool},{workspacePool}]=await Promise.all([import('../db'),import('../workspace-db')])
  await createEveOutcomeDelivery(pool,workspacePool)(scope,input)
}

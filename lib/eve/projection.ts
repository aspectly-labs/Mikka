import { parts, calls, turn, failure as eveFailure, type SessionView, type TurnOutcome } from 'eve/events'
import type { sessions } from 'eve/server'
import type { EveScope } from './scope'
import { QUIET_REPLY } from '../attention/handoff'
import { subscriptionRefusal } from '../primitives/error-input'
import { safeErrorSummary } from '../primitives/cleanup'
import { historyModelLabel } from '../history-model'

export const eveStreamId = (sessionId: string, turnId: string) => `eve:${sessionId}:${turnId}`

const FAILURE_CODE = /^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}(?: · ref [A-Za-z0-9_-]{1,128})?$/

/** Compatibility history is derived from the eve committed view, never used as eve model history. */
export function projectEveTurn(view:SessionView,sessionId:string,turnId:string,outcome:TurnOutcome, {
  stoppedText, model, displayOrder,
}: { stoppedText?: string; model?: string | null; displayOrder?: readonly string[] } = {}) {
  const nativeTurn = turn(view, turnId)
  const error = outcome === 'failed' && nativeTurn?.outcome === 'cancelled'
    ? eveFailure(view, turnId)
    : nativeTurn?.error
  const code=typeof error?.code==='string' && error.code===error.code.trim() && /^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/.test(error.code) ? error.code : 'turn_failed'
  const content = parts(view,{turnId}).flatMap(part => (part.kind === 'text' || part.kind === 'reasoning') && typeof part.value === 'string' ? [{id:'part:'+part.partId, value:{type:part.kind,text:part.value}}] : [])
  const tools = calls(view,{turnId,kind:'tool'})
  // An unstarted or refused turn can still settle with the prior session
  // state. Only attribute committed assistant output from this turn.
  const mikkaModel = content.length || tools.length || stoppedText ? historyModelLabel(model) : undefined
  // Only the closed preparation refusal, before any tool ran, establishes that no task started.
  // Its own refusal code survives so the chat names the recovery: a missing model reads
  // modelRequired, a borrowed subscription unavailable (#3028, #3057).
  const hookCode=code==='HOOK_FAILED' && !tools.length && typeof error?.message==='string' ? /^Hook "[^"\r\n]{1,128}" failed: ([a-zA-Z][a-zA-Z0-9_.]{0,127})(?: \([a-z][a-z0-9_]*\))?$/.exec(error.message)?.[1] : undefined
  const refused=hookCode && subscriptionRefusal(hookCode) ? hookCode : undefined
  // Eve's committed facts map its internal details.errorId to ErrorInfo.id.
  const reference=error?.id
  const failure=typeof refused==='string' ? refused : code+(typeof reference==='string' && reference===reference.trim() && /^[A-Za-z0-9_-]{1,128}$/.test(reference) ? ` · ref ${reference}` : '')
  const toolCalls = tools.map(call => ({ id:'call:'+call.callId, value:{ type:'tool-call',toolCallId:call.callId,toolName:call.name,input:call.input ?? {} } }))
  const ordered = [...content, ...toolCalls]
  if (displayOrder && tools.length && content.length) {
    const rank = new Map(displayOrder.map((id, index) => [id, index]))
    if (ordered.every(part => rank.has(part.id))) ordered.sort((a,b) => rank.get(a.id)! - rank.get(b.id)!)
  }
  const stopped = outcome === 'cancelled' ? { mikkaStopped:true, ...(stoppedText ? {mikkaDisplay:{version:1, kind:'reply', text:stoppedText}} : {}) } : {}
  const output = tools.filter(call => ['completed','failed','cancelled','rejected'].includes(call.state)).map(call => ({
    type:'tool-result',toolCallId:call.callId,toolName:call.name,
    output:{type:'json',value:call.output ?? (call.state === 'completed' ? null : {error:call.error?.code ?? call.state})},
  }))
  return [
    {role:'assistant',content:ordered.map(part => part.value),mikkaStreamId:eveStreamId(sessionId,turnId),
      ...(mikkaModel ? { mikkaModel } : {}),...stopped,...(outcome === 'failed' ? {mikkaFailure:failure} : {})},
    ...(output.length ? [{role:'tool',content:output}] : []),
  ]
}

/** The settled frame can omit interrupted output. Read the committed native facts through this turn's end. */
export async function stoppedTurnDisplay(reader:ReturnType<typeof sessions.attach>,turnId:string,startIndex:number) {
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    const text: string[] = []
    let interrupted = false
    try {
      for await (const event of reader.stream({ follow:false, startIndex, signal:AbortSignal.timeout(5_000) })) {
        if (event.type === 'turn.settled' && event.data.turnId === turnId) return interrupted ? text.join('\n\n') : undefined
        if (event.type !== 'content.completed' || event.scope?.turnId !== turnId || event.data.kind !== 'text' || typeof event.data.value !== 'string') continue
        text.push(event.data.value)
        if (event.data.interrupted) interrupted = true
      }
    } catch (error) {
      // Open a fresh bounded reader once. A partially read attempt never contributes duplicate text.
      lastError = error
    }
  }
  // A failed display read must not prevent the product from recording Stop and releasing its lease.
  console.warn('eve_stopped_transcript_unavailable', lastError !== undefined ? safeErrorSummary(lastError) : {})
  return undefined
}

function visibleAssistantText(messages: readonly unknown[]): string | null {
  const blocks: string[] = []
  for (const item of messages) {
    if (!item || typeof item !== 'object' || !('role' in item) || item.role !== 'assistant' || !('content' in item)) continue
    if (typeof item.content === 'string') {
      if (item.content.trim()) blocks.push(item.content)
    } else if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part && typeof part === 'object' && 'type' in part && part.type === 'text' && 'text' in part && typeof part.text === 'string' && part.text.trim()) {
          blocks.push(part.text)
        }
      }
    }
  }
  const text = blocks.join('\n').trim()
  return text && text !== QUIET_REPLY ? text : null
}

export async function projectTurnState(scope:EveScope,sessionId:string,turnId:string,working:boolean,messages?:unknown[],settlement?:{outcome:TurnOutcome;sourceEventId?:string}) {
  if (scope.surface !== 'web') return true
  const [{db},{sql},{maskDeep,credentialMasker},{assertCredentialSafeChat},{lockBotChat,notifyBotChatChanged,settleHostedBotTurn}] = await Promise.all([
    import('../db'),import('drizzle-orm'),import('../secrets/mask'),import('../credentials/chat-guard'),import('../threads/foreman-home'),
  ])
  const safe = messages ? maskDeep(messages,credentialMasker) : undefined
  if (safe) await assertCredentialSafeChat(scope.ownerId,safe)
  return db.transaction(async tx => {
    await lockBotChat(tx, scope)
    const authority = settlement
      ? await (await import('./goal-store')).eveGoalTurnAuthority(tx, scope, { sessionId, turnId }) : 'ordinary'
    if (authority === 'stale') return false
    const stopping = authority === 'stopping'
    const reply = stopping ? [{ role: 'assistant', content: [], mikkaStreamId: eveStreamId(sessionId, turnId), mikkaStopped: true }] : safe
    const code = !working && !stopping && settlement?.outcome === 'failed'
      ? messages?.flatMap(value => value && typeof value === 'object' && 'mikkaFailure' in value && typeof value.mikkaFailure === 'string' && FAILURE_CODE.test(value.mikkaFailure) ? [value.mikkaFailure] : [])[0] ?? 'turn_failed'
      : null
    if (reply) {
      const inserted = await tx.execute(sql`INSERT INTO eve_projection_receipts(session_id,event_key) VALUES(${sessionId},${turnId}) ON CONFLICT DO NOTHING RETURNING event_key`)
      if (!inserted.rows.length) return !stopping
      if (settlement?.sourceEventId) {
        await settleHostedBotTurn(tx, scope, settlement.sourceEventId, stopping ? 'cancelled' : settlement.outcome, {
          response: visibleAssistantText(reply),
          failureCode: code,
        })
      }
      const position = Number((await tx.execute(sql`SELECT coalesce(max(position),0) AS last FROM coordinator_messages WHERE "userId"=${scope.ownerId} AND "botId"=${scope.botId}::uuid`)).rows[0]?.last ?? 0)
      for (const [index, message] of reply.entries()) {
        const stored = settlement?.sourceEventId && message && typeof message === 'object' && 'role' in message && message.role === 'assistant'
          ? { ...message, mikkaAttemptId: settlement.sourceEventId }
          : message
        await tx.execute(sql`INSERT INTO coordinator_messages(id,"userId","botId",position,message) VALUES(${crypto.randomUUID()}::uuid,${scope.ownerId},${scope.botId}::uuid,${position+index+1},${JSON.stringify(stored)}::jsonb)`)
      }
    }
    const leaseUntil = working ? new Date(Date.now()+24*60*60*1000) : null
    if (working) await tx.execute(sql`INSERT INTO coordinator_sessions("userId","botId","leaseHolder","leaseUntil","updatedAt") VALUES(${scope.ownerId},${scope.botId}::uuid,${sessionId},${leaseUntil},now()) ON CONFLICT("userId","botId") DO UPDATE SET "leaseHolder"=excluded."leaseHolder","leaseUntil"=excluded."leaseUntil","lastError"=null,"lastErrorAt"=null,"lastFailure"=null,"updatedAt"=now()`)
    else {
      await tx.execute(sql`UPDATE coordinator_sessions SET "leaseHolder"=null,"leaseUntil"=null,"lastError"=${code},"lastErrorAt"=${code?new Date():null},"lastFailure"=null,"updatedAt"=now() WHERE "userId"=${scope.ownerId} AND "botId"=${scope.botId}::uuid AND "leaseHolder"=${sessionId}`)
      if(code&&settlement?.sourceEventId) await tx.execute(sql`UPDATE coordinator_messages m SET message=m.message||jsonb_build_object('mikkaFailure',${code}::text)
        WHERE m."userId"=${scope.ownerId} AND m."botId"=${scope.botId}::uuid AND m.message->>'role'='user'
        AND m.message#>>'{mikkaUserEvent,id}'=${settlement.sourceEventId} AND EXISTS(SELECT 1 FROM coordinator_events e WHERE e.id=${settlement.sourceEventId}::uuid AND e."userId"=m."userId" AND e."botId"=m."botId" AND e.kind='user_message')`)
    }
    await notifyBotChatChanged(tx, scope)
    return !stopping
  })
}

import 'server-only'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { answersNativeQuestion, type NativeAnswer } from '@mikka/protocol/device'
import { ActionFailureError } from '../action-error'
import { db } from '../db'
import { agentRuns } from '../db/schema'
import { notifyDeviceWork } from '../device-gateway-notify'
import { runChanged } from '../live/panels'

export interface NativeReply {
  threadId: string
  expectedOwnerId: string
  expectedWorkspaceId: string
  expectedLatestRunId: string
  nativeAnswer: NativeAnswer
}

export async function answerInput(ownerId: string, workspaceId: string, runId: string, answer: NativeAnswer) {
  const { requestId } = answer
  const active = and(eq(agentRuns.id, runId), eq(agentRuns.userId, ownerId), eq(agentRuns.workspaceId, workspaceId),
    inArray(agentRuns.status, ['running', 'waiting_input']), isNull(agentRuns.stopRequestedAt),
    isNull(agentRuns.deletedAt), sql`${agentRuns.leaseExpiresAt} > now()`)
  const inputs = agentRuns.inputRequests
  const [run] = await db.select({ inputs }).from(agentRuns).where(active).limit(1)
  const pending = run?.inputs?.[requestId]
  if (!pending?.request || !answersNativeQuestion(pending.request, answer))
    throw new ActionFailureError('threadReplaced')

  // Match this call only. A concurrent question or its answer stays intact.
  const response = sql`${JSON.stringify(answer)}::jsonb`
  const [sent] = await db.update(agentRuns).set({
    inputRequests: sql`jsonb_set(${inputs}, ARRAY[${requestId}::text, 'answer'], ${response})`,
  }).where(and(active,
    sql`${inputs}->${requestId}::text->'request'=${JSON.stringify(pending.request)}::jsonb`,
    sql`coalesce(${inputs}->${requestId}::text->'answer', ${response})=${response}`,
  )).returning({ deviceId: agentRuns.deviceId })
  if (!sent) throw new ActionFailureError('threadReplaced')
  notifyDeviceWork(sent.deviceId)
  await runChanged(db, runId)
  return { sent: true as const, runId, continued: false as const }
}

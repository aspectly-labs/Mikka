import 'server-only'
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { db, pool } from '@/lib/db'
import { agentRuns, coordinatorEvents, runMessages } from '@/lib/db/schema'
import { sendOwnedRunMessage } from '@/lib/run-control'
import { activeWorkspaceShareIssuer, requireTaskWorkspace, withTaskWorkspace } from '@/lib/task-workspace'
import { enterprisePrincipal, type EnterpriseReader } from '@/lib/enterprise/principal'
import { tokenWorkspace } from '@/lib/tokens/principal'

const DEFAULT_RUN_MESSAGES_LIMIT = 1_000

/**
 * The caller has authorized these run IDs. Only the reader's own sends include
 * a retry identity. Defaults to the newest RUN_MESSAGES_LIMIT rows; pass
 * `{ limit: null }` only for cursor-paginated thread readers that require full
 * chain history before slicing.
 */
export async function readRunMessages(userId: string, runIds: string[], options?: { limit?: number | null }) {
  if (!runIds.length) return []
  const { systemEventDataSchema } = await import('@mikka/protocol/slash-commands')
  const base = db.select({
    id: runMessages.id, text: runMessages.text, createdAt: runMessages.createdAt, sourceRunId: runMessages.runId, userId: runMessages.userId,
    editable: sql<boolean>`${runMessages.userId}=${userId} AND ${runMessages.origin}='owner' AND ${runMessages.deliveredAt} IS NOT NULL AND failure IS NULL`,
    submissionId: sql<string | null>`${coordinatorEvents.payload}#>>'{threadSubmission,requestId}'`,
    systemEvent: sql<unknown>`${coordinatorEvents.payload}->'threadSystemEvent'`,
  })
    .from(runMessages).leftJoin(coordinatorEvents, and(eq(coordinatorEvents.id, runMessages.id),
      eq(coordinatorEvents.userId, runMessages.userId), inArray(coordinatorEvents.kind, ['user_message', 'thread_system_event'])))
    .where(inArray(runMessages.runId, runIds))
  const rawRows = options?.limit === null
    ? await base.orderBy(asc(runMessages.createdAt), asc(runMessages.id))
    : (await base
        .orderBy(desc(runMessages.createdAt), desc(runMessages.id))
        .limit(Math.max(1, Math.min(options?.limit ?? DEFAULT_RUN_MESSAGES_LIMIT, DEFAULT_RUN_MESSAGES_LIMIT)))).reverse()
  const mapped = rawRows.map(({ userId: rowUserId, submissionId, systemEvent, ...rest }) => {
    const parsed = systemEvent ? systemEventDataSchema.safeParse(systemEvent) : null
    return {
      ...rest,
      submissionId: rowUserId === userId ? submissionId : null,
      ...(parsed?.success ? { systemEvent: parsed.data } : {}),
    }
  })
  const { enrichSideNoteEvents } = await import('@/lib/thread-commands')
  return enrichSideNoteEvents(pool, userId, mapped)
}

/** A message to the running agent; the daemon delivers it. */
export type AccountPeerMessageAdmission = {
  reader: EnterpriseReader & { [tokenWorkspace]: string }
  workspaceId: string
}

async function answerEndedFactoryQuestion(
  userId: string,
  runId: string,
  text: string,
  source: { source: 'human'; sessionId: string },
  messageId?: string,
): Promise<void> {
  const { factoryRuntimeForBot } = await import('@/lib/factory/runtime')
  const {
    rows: [identity],
  } = await pool.query(
    `SELECT q.id,t."botId" FROM factory_questions q JOIN factory_tasks t ON t.id=q."taskId"
     WHERE q."originRunId"=$1 AND q."userId"=$2 AND t."userId"=$2`,
    [runId, userId],
  )
  if (!identity) throw new ActionFailureError('runNotActive')
  // The task owns this scope. A worker can also belong to a Bot when its
  // legacy Factory task is unscoped; neither the caller nor worker chooses it.
  const factoryQuestions = factoryRuntimeForBot(identity.botId).questions
  const q = await factoryQuestions.read(userId, identity.id)
  if (q.status === 'resolved' && q.continuationRunId) {
    const previous = q.answer as {
      input?: { text?: string; reference?: unknown }
    } | null
    if (previous?.input?.text !== text) {
      return addRunMessage(userId, { runId: q.continuationRunId, text }, source, messageId)
    }
  }
  const { factoryEventId } = await import('@/lib/factory/event-id')
  const { questionReference } = await import('@/lib/factory/questions/store')
  const { questionFingerprint } = await import('@/lib/factory/questions/contract')
  const previous = q.answer as {
    input?: { reference?: ReturnType<typeof questionReference> }
  } | null
  const answerId = factoryEventId(
    'task-thread-question-answer',
    questionFingerprint({ questionId: q.id, userId, text }),
  )
  await factoryQuestions.answer(
    { source: 'human', userId, sessionId: source.sessionId },
    {
      reference:
        q.answerId === answerId && previous?.input?.reference
          ? previous.input.reference
          : questionReference(q),
      answerId,
      text,
    },
  )
}

export async function addRunMessage(
  userId: string,
  input: { runId: string; text: string },
  source: 'user' | 'peer' | { source: 'human'; sessionId: string } | { source: 'orchestrator' } | { source: 'peer'; admission: AccountPeerMessageAdmission } = 'user',
  messageId?: string,
): Promise<void> {
  const parsed = z
    .object({ runId: z.uuid(), text: z.string().trim().min(1).max(10_000) })
    .safeParse(input)
  if (!parsed.success) throw new ActionFailureError('messageRequired')
  const [authorized] = await db.select({ workspaceId: agentRuns.workspaceId }).from(agentRuns)
    .where(and(eq(agentRuns.id, parsed.data.runId), eq(agentRuns.userId, userId))).limit(1)
  if (!authorized?.workspaceId) throw new ActionFailureError('runNotFound')
  if (typeof source === 'object' && source.source === 'peer') {
    const { reader, workspaceId } = source.admission
    const credential = reader[enterprisePrincipal]
    if (authorized.workspaceId !== workspaceId || reader[tokenWorkspace] !== workspaceId
      || reader.id === userId || credential?.kind !== 'pat' || credential.workspaceId !== workspaceId)
      throw new ActionFailureError('runNotFound')
    // The peer authorizes the request. The active recipient still owns the run.
    return withTaskWorkspace(reader, workspaceId, async () => {
      if (!await activeWorkspaceShareIssuer(userId, workspaceId)) throw new ActionFailureError('runNotFound')
      await sendOwnedRunMessage(db, userId, { ...parsed.data, ...(messageId ? { messageId } : {}) }, 'peer')
    })
  }
  await requireTaskWorkspace(userId, authorized.workspaceId)
  // Ordinary user/peer traffic keeps main's single locked owner/state check.
  // Only a host-attested browser session may enter ended Factory questions.
  if (typeof source === 'string' || source.source === 'orchestrator')
    return sendOwnedRunMessage(db, userId, { ...parsed.data, ...(messageId ? { messageId } : {}) }, typeof source === 'string' ? source : 'peer')
  const [run] = await db
    .select({ id: agentRuns.id, status: agentRuns.status })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, parsed.data.runId), eq(agentRuns.userId, userId)))
    .limit(1)
  if (!run) throw new ActionFailureError('runNotFound')
  if (!['queued', 'preparing', 'running', 'waiting_input', 'finishing'].includes(run.status)) {
    await answerEndedFactoryQuestion(userId, run.id, parsed.data.text, source, messageId)
    return
  }
  await sendOwnedRunMessage(db, userId, { ...parsed.data, ...(messageId ? { messageId } : {}) }, 'user')
}

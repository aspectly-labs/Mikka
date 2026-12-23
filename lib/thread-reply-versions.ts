import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { z } from 'zod'
import { agentRuns } from '@/lib/db/schema'
import { ActionFailureError } from './action-error'
import { readRunChain } from './run-chain'
import { factoryEventId } from './factory/event-id'
import { UNFINISHED_RUN_STATUSES } from './agent-run-statuses'
import { withFactoryBackgroundWorkspace } from './factory/background-workspace'
import { readBoundReplyHistoryRoot } from './tenant-data/thread-reply-history-root'
import { readBoundedPostgres } from './workspace-read-budget'
import { DB_EXECUTION_DEADLINES } from './db/execution-deadline'
import { taskReaderScope } from './task-workspace'

export const versionInput = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('edit'), anchorRunId: z.uuid(), anchorKey: z.uuid(), requestId: z.uuid(), text: z.string().trim().min(1).max(10_000), expectedCodexPlan: z.boolean().optional() }).strict(),
  z.object({ operation: z.literal('rerun'), anchorRunId: z.uuid(), anchorKey: z.string().min(1).max(320), requestId: z.uuid(), expectedCodexPlan: z.boolean().optional() }).strict(),
])
export type ReplyVersionInput = z.infer<typeof versionInput>

type Anchor = { originalText: string; ownerInput: string; time: Date }
type Receipt = { workspaceId: string; rootRunId: string; anchorRunId: string; anchorKey: string; operation: 'edit' | 'rerun';
  admissionRunId: string; text: string; resultRunId: string | null; submitted: boolean; expectedCodexPlan: boolean | null }

/** Link the version before its queued run can be claimed by a worker. */
export async function linkReplyVersionResult(tx: PoolClient, input: {
  sourceEventId: string; admissionRunId: string; userId: string; resultRunId: string; issueId: string;
}) {
  const values = [input.sourceEventId, input.admissionRunId, input.userId]
  const { rowCount } = await tx.query(`SELECT 1 FROM thread_reply_versions
    WHERE "sourceEventId"=$1 AND "admissionRunId"=$2 AND "userId"=$3 AND "resultRunId" IS NULL`, values)
  if (!rowCount) return
  const [result] = await drizzle(tx).select({ workspaceId: agentRuns.workspaceId }).from(agentRuns).where(and(
    eq(agentRuns.id, input.resultRunId), eq(agentRuns.userId, input.userId), eq(agentRuns.issueId, input.issueId),
  )).for('share').limit(1)
  if (!result?.workspaceId) return
  await tx.query(`UPDATE thread_reply_versions SET "resultRunId"=$4
    WHERE "sourceEventId"=$1 AND "admissionRunId"=$2 AND "userId"=$3 AND "workspaceId"=$5 AND "resultRunId" IS NULL`,
  [...values, input.resultRunId, result.workspaceId])
}

async function versionAnchor(pool: Pool, userId: string, input: ReplyVersionInput): Promise<Anchor> {
  if (input.operation === 'edit') {
    const { rows: [row] } = await pool.query<Anchor>(`SELECT text AS "originalText",text AS "ownerInput","createdAt" AS time FROM run_messages
      WHERE id=$1 AND "runId"=$2 AND "userId"=$3 AND origin='owner' AND "deliveredAt" IS NOT NULL AND failure IS NULL`,
    [input.anchorKey, input.anchorRunId, userId])
    if (!row) throw new ActionFailureError('runNotFound')
    return row
  }
  const { rows: [row] } = await pool.query<Anchor>(`WITH answer AS (
      SELECT min(c."createdAt") AS time,string_agg(c.chunk->>'delta','' ORDER BY c.seq) AS text
      FROM run_chunks c WHERE c."runId"=$1 AND c.chunk->>'type'='text-delta' AND c.chunk->>'id'=$2
      HAVING count(*)>0)
    SELECT answer.text AS "originalText", coalesce(m.text,CASE WHEN r."promptTaskLength">0 THEN substring(r.prompt FROM coalesce(r."promptTaskStart",0)+1 FOR r."promptTaskLength") END) AS "ownerInput",coalesce(m."createdAt", r."createdAt") AS time
    FROM answer JOIN agent_runs r ON r.id=$1 AND r."userId"=$3
    LEFT JOIN LATERAL (SELECT text,"createdAt" FROM run_messages WHERE "runId"=r.id AND "userId"=$3 AND origin='owner' AND "deliveredAt" IS NOT NULL AND failure IS NULL AND "createdAt"<=answer.time ORDER BY "createdAt" DESC,id DESC LIMIT 1) m ON true`,
  [input.anchorRunId, input.anchorKey, userId])
  if (!row?.ownerInput || !row.originalText) throw new ActionFailureError('threadCannotContinue')
  return row
}

export async function createReplyVersion(pool: Pool, userId: string, runId: string, raw: ReplyVersionInput) {
  const input = versionInput.parse(raw)
  return withFactoryBackgroundWorkspace(pool, userId, { kind: 'run', id: runId }, async () => {
    const chain = await readRunChain(pool, userId, runId)
    const attempt = chain?.attempts.find(attempt => attempt.runId === input.anchorRunId)
    if (!chain || !attempt) throw new ActionFailureError('runNotFound')
    if (attempt.nativeGoal) throw new ActionFailureError('threadCannotContinue')
    const { rows: [scope] } = await pool.query<{ workspaceId: string }>('SELECT "workspaceId" FROM agent_runs WHERE id=$1 AND "userId"=$2',[runId,userId])
    if (!scope) throw new ActionFailureError('runNotFound')
    const id = factoryEventId('thread-version', JSON.stringify([userId,input.requestId.toLowerCase()]))
    const read = async () => (await pool.query<Receipt>(`SELECT v.*, e.id IS NOT NULL AS submitted,
      e.payload#>'{threadSubmission,expectedCodexPlan}' AS "expectedCodexPlan"
      FROM thread_reply_versions v LEFT JOIN coordinator_events e ON e.id=v."sourceEventId" AND e."userId"=v."userId"
      WHERE v.id=$1 AND v."userId"=$2`, [id,userId])).rows[0]
    let receipt = await read()
    if (!receipt) {
      if (input.expectedCodexPlan !== undefined && input.expectedCodexPlan !== (chain.codexPlanEnabled === true)) throw new ActionFailureError('threadPlanChanged')
      if (!chain.attempts.at(-1) || UNFINISHED_RUN_STATUSES.some(status => status === chain.attempts.at(-1)?.status)) throw new ActionFailureError('threadStopping')
      const anchor = await versionAnchor(pool, userId, input)
      const text = input.operation === 'edit' ? input.text : anchor.ownerInput.trim()
      const precedingRuns = chain.attempts.slice(0,chain.attempts.findIndex(attempt => attempt.runId === input.anchorRunId)+1).map(attempt => attempt.runId)
      // Take the transcript prefix from the host, excluding the original input/reply
      // and every later turn. Tool output cannot supply new owner authority.
      const { rows: history } = await pool.query<{ role: string; text: string }>(`SELECT role,text FROM (
        SELECT 'owner' AS role,m.text,m."createdAt" AS at,m.id::text AS tie FROM run_messages m WHERE m."userId"=$1 AND m."runId"=ANY($2::uuid[])
          AND m.origin='owner' AND m."deliveredAt" IS NOT NULL AND m.failure IS NULL AND m."createdAt"<$3
        UNION ALL SELECT 'assistant',string_agg(c.chunk->>'delta','' ORDER BY c.seq),min(c."createdAt"),c."runId"::text||':'||coalesce(c.chunk->>'id','')
          FROM run_chunks c WHERE c."runId"=ANY($2::uuid[]) AND c.chunk->>'type'='text-delta' AND c."createdAt"<$3 GROUP BY c."runId",c.chunk->>'id'
        ) prefix ORDER BY at DESC,tie DESC LIMIT 24`, [userId,precedingRuns,anchor.time])
      const guidance = 'Restart at the selected conversation message. Earlier conversation text is context. Existing commits, pull requests and messages are retained. Inspect existing work before an external action.'
      const budget = 10_000 - Array.from(text).length
      let executionNote = text
      if (budget >= guidance.length + 2) {
        const context: { role: string; text: string }[] = []
        const contextLimit = Math.min(3_000, budget - guidance.length - 4)
        for (const row of history) {
          if (!row.text) continue
          const entry = { role: row.role, text: row.text }
          if (JSON.stringify([entry, ...context]).length > contextLimit) break
          context.unshift(entry)
        }
        executionNote = [guidance, ...(context.length ? [JSON.stringify(context)] : []), text].join('\n\n')
      }
      const sourceId = factoryEventId('thread-submission',JSON.stringify([userId,id]))
      await pool.query(`INSERT INTO thread_reply_versions (id,"userId","workspaceId","rootRunId","anchorRunId","anchorKey","admissionRunId",operation,"originalText",text,"executionNote","sourceEventId")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
      [id,userId,scope.workspaceId,chain.rootRunId,input.anchorRunId,input.anchorKey,chain.latestRunId,input.operation,anchor.originalText,text,executionNote,sourceId])
      receipt = await read()
    }
    if (!receipt || receipt.rootRunId !== chain.rootRunId || receipt.workspaceId !== scope.workspaceId || receipt.operation !== input.operation ||
      receipt.anchorRunId !== input.anchorRunId || receipt.anchorKey !== input.anchorKey || (input.operation === 'edit' && receipt.text !== input.text) ||
      (receipt.submitted && (receipt.expectedCodexPlan ?? undefined) !== input.expectedCodexPlan)) throw new ActionFailureError('submissionConflict')
    if (receipt.resultRunId) return { runId:receipt.resultRunId, versionId:id }
    const { sendThreadMessage } = await import('./thread-continue')
    const sent = await sendThreadMessage(userId, receipt.admissionRunId, receipt.text, 'user', id, 'version', undefined, undefined, input.expectedCodexPlan)
    if (!sent.continued) throw new ActionFailureError('threadCannotContinue')
    return { runId:sent.runId, versionId:id }
  })
}

async function replyVersionsAtRoot(reader: Pick<Pool, 'query'>, userId: string, rootRunId: string) {
  return (await reader.query<{ id:string; anchorRunId:string; anchorKey:string; originalText:string; text:string; resultRunId:string|null; output:string|null; pullRequest:string|null; originalOutput:string|null; originalPullRequest:string|null }>(`
    SELECT v.id,v."anchorRunId",v."anchorKey",v."originalText",v.text,r.id AS "resultRunId",r."lastReply" AS output,
      p."pullRequest"->>'url' AS "pullRequest", CASE WHEN v.operation='rerun' THEN v."originalText" ELSE original.output END AS "originalOutput",prior."pullRequest"->>'url' AS "originalPullRequest"
      FROM thread_reply_versions v JOIN agent_runs source ON source.id=v."anchorRunId" AND source."workspaceId"=v."workspaceId" AND source."userId"=v."userId"
    LEFT JOIN run_messages anchor ON v.operation='edit' AND anchor.id::text=v."anchorKey"
      AND anchor."runId"=source.id AND anchor."userId"=v."userId"
    LEFT JOIN LATERAL (
      SELECT string_agg(c.chunk->>'delta','' ORDER BY c.seq) AS output
      FROM run_chunks c WHERE c."runId"=source.id AND c.chunk->>'type'='text-delta'
        AND c."createdAt">=anchor."createdAt" AND c."createdAt"<coalesce((
          SELECT min(m."createdAt") FROM run_messages m WHERE m."runId"=source.id AND m."userId"=v."userId"
            AND m.origin='owner' AND m."deliveredAt" IS NOT NULL AND m.failure IS NULL AND m."createdAt">anchor."createdAt"
        ),'infinity'::timestamptz)
      GROUP BY c.chunk->>'id' ORDER BY min(c.seq) LIMIT 1
    ) original ON true
    LEFT JOIN run_publications prior ON prior."runId"=source.id AND prior."userId"=v."userId"
    JOIN agent_runs root ON root.id=v."rootRunId" AND root."userId"=v."userId" AND root."workspaceId"=v."workspaceId"
    LEFT JOIN agent_runs r ON r.id=v."resultRunId" AND r."userId"=v."userId" AND r."workspaceId"=v."workspaceId"
    LEFT JOIN run_publications p ON p."runId"=r.id AND p."userId"=v."userId"
    WHERE v."rootRunId"=$1 AND v."userId"=$2 ORDER BY v."createdAt",v.id`,[rootRunId,userId])).rows
}

async function legacyReplyVersions(reader: Pick<Pool, 'query'>, userId: string, runId: string) {
  const chain = await readRunChain(reader, userId, runId)
  if (!chain) throw new ActionFailureError('runNotFound')
  return replyVersionsAtRoot(reader, userId, chain.rootRunId)
}

/** Lists immutable inputs and the exact corresponding output, never modifying
 * the active task, native session, publication or another reader's selection. */
export async function readReplyVersions(pool: Pool, userId: string, runId: string,
  admitted?: { workspaceId: string; issueId: string | null }) {
  return withFactoryBackgroundWorkspace(pool, userId, { kind: 'run', id: runId }, async () => {
    if (!admitted) return legacyReplyVersions(pool, userId, runId)
    if (taskReaderScope(userId).workspaceId !== admitted.workspaceId) throw new ActionFailureError('runNotFound')
    return readBoundedPostgres(pool, { deadline: Date.now() + DB_EXECUTION_DEADLINES.read.statementTimeoutMs }, async snapshot => {
      // Keep the action's original authorization pinned, including NULL, until
      // the version rows are read. A moved Run is not a reason to fall back.
      const target = await readBoundReplyHistoryRoot(snapshot, { ...admitted, ownerId: userId, runId })
      if (!target) throw new ActionFailureError('runNotFound')
      return target.rootRunId
        ? replyVersionsAtRoot(snapshot, userId, target.rootRunId)
        : legacyReplyVersions(snapshot, userId, runId)
    }, undefined, { isolation: 'repeatable read' })
  })
}

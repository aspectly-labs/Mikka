import 'server-only'
import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { githubThreadEventSchema, type GitHubThreadEvent } from '@mikka/protocol/slash-commands'
import { armDueTimerSoon } from './due-timer'
import { ActionFailureError } from './action-error'
import { factoryEventId } from './factory/event-id'
import { runChanged } from './live/panels'
import { readRunChain, type RunChain } from './threads/read'
import { UNFINISHED_RUN_STATUSES } from './agent-run-statuses'
import { withFactoryBackgroundWorkspace } from './factory/background-workspace'
import { jsonbSafeUuidSql, jsonbTextSql } from './primitives/jsonb-predicates'
import { agentRuns } from './db/schema'
import { standaloneRunBound } from './tenant-data/thread-bindings'
import { standaloneReplyCandidates } from './tenant-data/standalone-replies'
import { StandaloneMachineBusy } from './threads/standalone-input'

type QueueRow = {
  id: string
  requestId: string
  requestedRunId: string
  runId: string
  rootRunId: string
  userId: string
  workspaceId: string
  text: string
  status: 'queued' | 'delivering' | 'cancelled' | 'sent' | 'failed'
  claimRunId?: string | null
  claimMode?: 'steer' | 'afterRun' | null
  failureCode: string | null
  systemEvent: GitHubThreadEvent | null
}

const isActive = (status?: string) => UNFINISHED_RUN_STATUSES.some(value => value === status)

const queueSupported = sql`(r."issueId" IS NOT NULL AND r."deviceRepoId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM factory_attempts f WHERE f."runId"=r.id AND f.stage IN ('review','verify','monitor')))`

async function canQueueReply(query: Pick<Pool, 'query'>, userId: string, runId: string,
  run: { workspaceId: string; issueId: string | null; continuable: boolean }) {
  return run.continuable || (run.issueId === null && Boolean(await standaloneRunBound(query, userId, run.workspaceId, runId)))
}

const queueControlKey = (queueId: string) => `thread-queue-control:${queueId}`
const originalQueueKey = (queueId: string) => `thread-queue-original:${queueId}`
const textDigest = (text: string) => createHash('sha256').update(text).digest('hex')

type QueuedControl = import('./thread-continue').ThreadMessageControl

// Standalone continuations accept text only, including explicit Send as text.
function canQueueControl(issueId: string | null, control?: QueuedControl) {
  return issueId !== null || !control || control.kind === 'client_composed'
}

/** Structural comparison immune to PostgreSQL jsonb key reordering. */
export function sameQueuedControl(a: QueuedControl | undefined, b: QueuedControl | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'compact' && b.kind === 'compact') {
    return (a.instructions ?? null) === (b.instructions ?? null)
  }
  if (a.kind === 'slash' && b.kind === 'slash') {
    return a.name === b.name && (a.args ?? null) === (b.args ?? null)
  }
  return a.kind === 'client_composed' && b.kind === 'client_composed'
}

async function readQueuedControl(query: Pick<Pool, 'query'>, userId: string, queueId: string): Promise<QueuedControl | undefined> {
  const { rows: [row] } = await query.query<{ control: unknown }>(
    `SELECT payload->'threadQueuedControl' AS control FROM coordinator_events WHERE "userId"=$1 AND "dedupeKey"=$2 LIMIT 1`,
    [userId, queueControlKey(queueId)],
  )
  return row?.control && typeof row.control === 'object' ? (row.control as QueuedControl) : undefined
}

// The first edit freezes admission. Read both parts in one snapshot so
// a concurrent edit cannot pair the original text with the new control.
async function queuedReceipt(query: Pick<Pool, 'query'>, userId: string, id: string, text: string, control?: QueuedControl) {
  const { rows: [row] } = await query.query<QueueRow & {
    original: { digest: string; control?: QueuedControl } | null
    control: QueuedControl | null
  }>(`SELECT q.*, original.payload AS original, current_control.payload->'threadQueuedControl' AS control
      FROM thread_queued_messages q
      LEFT JOIN coordinator_events original ON original."userId"=q."userId" AND original."dedupeKey"=$3
      LEFT JOIN coordinator_events current_control ON current_control."userId"=q."userId" AND current_control."dedupeKey"=$4
      WHERE q.id=$1 AND q."userId"=$2`, [id, userId, originalQueueKey(id), queueControlKey(id)])
  if (!row) return null
  const matches = row.original
    ? row.original.digest === textDigest(text) && sameQueuedControl(row.original.control, control)
    : row.text === text && sameQueuedControl(row.control ?? undefined, control)
  if (!matches) throw new ActionFailureError('submissionConflict')
  return row
}

export async function readQueuedReplyReceipt(pool: Pool, userId: string, chain: RunChain, text: string, requestId: string, requestedRunId: string, control?: QueuedControl) {
  const id = factoryEventId('thread-queue', JSON.stringify([userId, requestId.toLowerCase()]))
  const row = await queuedReceipt(pool, userId, id, text, control)
  if (!row) return null
  return withFactoryBackgroundWorkspace(pool, userId, { kind: 'run', id: row.runId }, async () => {
    if (row.rootRunId !== chain.rootRunId || row.requestedRunId !== requestedRunId) throw new ActionFailureError('submissionConflict')
    return { runId: row.runId, continued: false }
  })
}

export async function queueThreadReply(pool: Pool, userId: string, chain: RunChain, text: string, requestId: string, requestedRunId: string, control?: QueuedControl) {
  const id = factoryEventId('thread-queue', JSON.stringify([userId, requestId.toLowerCase()]))
  return withFactoryBackgroundWorkspace(pool, userId, { kind: 'run', id: chain.latestRunId }, async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const dispatchId = factoryEventId('thread-submission', JSON.stringify([userId, requestId.toLowerCase()]))
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [dispatchId])
      const { rows: [run] } = await drizzle(client).execute<{ status: string; workspaceId: string; stopRequestedAt: Date | null; continuable: boolean; issueId: string | null; botId: string | null }>(
        sql`SELECT r.status,r."workspaceId",r."stopRequestedAt",r."issueId",r."botId",${queueSupported} AS continuable
          FROM ${agentRuns} r WHERE r.id=${chain.latestRunId} AND r."userId"=${userId} FOR UPDATE`)
      if (!run) throw new ActionFailureError('runNotFound')
      // A replay can arrive after the original anchor finished. Match its
      // immutable request first, so it does not start a second execution.
      const { rows: [previous] } = await client.query<{ delivery: string | null }>(
        `SELECT payload#>>'{threadSubmission,delivery}' AS delivery FROM coordinator_events WHERE id=$1 AND "userId"=$2`,
        [dispatchId, userId])
      if (previous) {
        if (previous.delivery !== 'queue') throw new ActionFailureError('submissionConflict')
        // Completion won the original race. Let submitThreadOnce validate
        // and replay its immutable receipt outside this request lock.
        await client.query('COMMIT')
        return null
      }
      const saved = await queuedReceipt(client, userId, id, text, control)
      if (saved) {
        if (saved.rootRunId !== chain.rootRunId || saved.workspaceId !== run.workspaceId || saved.requestedRunId !== requestedRunId)
          throw new ActionFailureError('submissionConflict')
      }
      if (!saved && (requestedRunId !== chain.latestRunId || !canQueueControl(run.issueId, control) ||
        !await canQueueReply(client, userId, chain.latestRunId, run)))
        throw new ActionFailureError('threadDeliveryUnavailable')
      if (!saved && (!isActive(run.status) || run.stopRequestedAt)) throw new ActionFailureError('threadStopping')
      if (!saved) {
        await client.query(`INSERT INTO thread_queued_messages(id,"userId","workspaceId","rootRunId","runId",text,"requestId","requestedRunId")
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [id, userId, run.workspaceId, chain.rootRunId, chain.latestRunId, text, requestId, requestedRunId])
        if (control) {
          await client.query(
            `INSERT INTO coordinator_events (id, "userId", "botId", "issueId", kind, "dedupeKey", payload, tier, "deliveredAt")
             VALUES ($1, $2, $3, $4, 'user_message', $5, $6::jsonb, 'background', now())
             ON CONFLICT ("dedupeKey") DO NOTHING`,
            [crypto.randomUUID(), userId, run.botId ?? null, run.issueId ?? null, queueControlKey(id), JSON.stringify({ threadQueuedControl: control })],
          )
        }
      }
      await client.query('COMMIT')
      if (!saved) await runChanged(pool, chain.latestRunId)
      return { runId: saved?.runId ?? chain.latestRunId, continued: false }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  })
}

/** Store the provider occurrence before acknowledging Eve. No active-turn send is available for these rows. */
export async function queueGitHubThreadEvent(pool: Pool, userId: string, rootRunId: string, input: GitHubThreadEvent) {
  const event = githubThreadEventSchema.parse(input)
  const chain = await readRunChain(pool, userId, rootRunId)
  if (!chain || chain.rootRunId !== rootRunId) return
  const requestId = factoryEventId('github-thread-event', JSON.stringify([rootRunId, event.id]))
  const id = factoryEventId('thread-queue', JSON.stringify([userId, requestId]))
  const text = `GitHub system event (${event.event}) for ${event.pullUrl} at ${event.headSha}. Check the current pull request and required checks before acting. Continue the assigned task.`
  await withFactoryBackgroundWorkspace(pool, userId, { kind: 'run', id: chain.latestRunId }, async () => {
    const queued = await drizzle(pool).execute(sql`INSERT INTO thread_queued_messages
      (id,"userId","workspaceId","rootRunId","runId",text,"requestId","requestedRunId","systemEvent")
      SELECT ${id},r."userId",r."workspaceId",root.id,r.id,${text},${requestId},r.id,${JSON.stringify(event)}::jsonb
      FROM ${agentRuns} r JOIN ${agentRuns} root ON root.id=${rootRunId} AND root."userId"=r."userId" AND root."workspaceId"=r."workspaceId"
      WHERE r.id=${chain.latestRunId} AND r."userId"=${userId} AND r."deletedAt" IS NULL AND root."deletedAt" IS NULL
        AND root."threadReplacedBy" IS NULL AND r."stopRequestedAt" IS NULL AND r."issueId" IS NOT NULL
      ON CONFLICT DO NOTHING RETURNING id`)
    if (queued.rowCount) {
      armDueTimerSoon('run-recovery')
      await runChanged(pool, chain.latestRunId)
    }
  })
  await deliverQueuedThreadReply(pool, userId, chain.latestRunId, undefined, chain.rootRunId)
}

export async function threadDeliveryView(pool: Pool, ownerId: string, rootRunId: string, latestRunId: string): Promise<import('./thread-delivery').ThreadDeliveryView> {
  const { rows: [run] } = await drizzle(pool).execute<{ workspaceId: string; issueId: string | null; status: string; stopRequestedAt: Date | null; harness: string; canSteer: boolean; interrupt: boolean; continuable: boolean }>(
    sql`SELECT r."workspaceId",r.status,r."stopRequestedAt",coalesce(r."agentDefinition"->>'harness',a.harness) AS harness,
       EXISTS (SELECT 1 FROM devices d WHERE d.id=r."deviceId" AND d."ownerId"=r."userId" AND d.harnesses @> '[{"harness":"codex","installed":true,"activeTurnSteer":true}]'::jsonb) AS "canSteer",
       r."issueId", ${queueSupported} AS continuable,
       EXISTS (SELECT 1 FROM factory_tasks t JOIN factory_attempts f ON f.id=t."attemptId" WHERE f."runId"=r.id
         AND t."userId"=r."userId" AND t."workspaceId"=r."workspaceId" AND t."issueId"=r."issueId"
         AND t.status='running' AND f.status='running' AND f."taskId"=t.id AND NOT (t.stage='spec' AND coalesce(t.route->'flowVersion','1'::jsonb)='2'::jsonb)) AS interrupt
       FROM ${agentRuns} r JOIN agents a ON a.id=r."agentId" WHERE r.id=${latestRunId} AND r."userId"=${ownerId}`)
  if (!run?.workspaceId) return { modes: [], queued: [] }
  const modes: import('./thread-delivery').ThreadDeliveryMode[] = []
  if (['preparing','running','finishing','queued'].includes(run.status) && !run.stopRequestedAt) {
    if (await canQueueReply(pool, ownerId, latestRunId, run)) modes.push('queue')
    if (run.status === 'running' && run.harness === 'codex' && run.canSteer) modes.push('steer')
    if (run.interrupt) modes.push('interrupt')
  }
  const workspaceId = run.workspaceId
  const { rows } = await pool.query<Pick<QueueRow,'id'|'text'|'status'|'failureCode'|'requestId'> & { canSendNow: boolean }>(
    `SELECT id,text,status,"failureCode","requestId","canSendNow" FROM (
       SELECT q.id,q.text,q.status,q."failureCode",q."requestId",
         coalesce(${jsonbTextSql(`ce.payload->'threadQueuedControl'`, 'kind')} <> 'compact', true) AS "canSendNow",
         q."createdAt"
       FROM thread_queued_messages q
       LEFT JOIN coordinator_events ce ON ce."userId"=q."userId" AND ce."dedupeKey"=('thread-queue-control:' || q.id::text)
       WHERE q."userId"=$1 AND q."workspaceId"=$2 AND q."rootRunId"=$3 AND q.status IN ('queued','delivering','failed') AND q."systemEvent" IS NULL
       UNION ALL
       SELECT m.id,e.payload->>'text',CASE WHEN m.failure IS NOT NULL OR r.status NOT IN ('running','preparing','waiting_input','finishing') THEN 'failed' ELSE 'delivering' END,
         CASE WHEN m.failure IS NOT NULL OR r.status NOT IN ('running','preparing','waiting_input','finishing') THEN 'threadDeliveryUnavailable' END,
         ${jsonbSafeUuidSql(`e.payload->'threadSubmission'`, 'requestId')},false AS "canSendNow",m."createdAt"
       FROM coordinator_events e JOIN run_messages m ON m.id=e.id AND m."userId"=e."userId"
       JOIN agent_runs r ON r.id=m."runId" AND r."userId"=m."userId" AND r."workspaceId"=$2
       WHERE e."userId"=$1 AND e.payload#>>'{threadSubmission,rootRunId}'=$3::uuid::text
         AND e.payload#>>'{threadSubmission,delivery}'='steer' AND m."deliveredAt" IS NULL
     ) pending ORDER BY "createdAt",id`, [ownerId, workspaceId, rootRunId])
  return { modes, queued: rows }
}

async function resolveEditedQueuedControl(
  client: PoolClient,
  userId: string,
  latestRunId: string,
  text: string,
  existingControl: QueuedControl | undefined,
): Promise<{ ok: true; control: QueuedControl | undefined } | { ok: false; reason: 'invalid' }> {
  if (existingControl?.kind === 'client_composed') {
    // Preserve explicit "Send as text" literal delivery through text edits.
    return { ok: true, control: existingControl }
  }
  const slashProtocol = await import('@mikka/protocol/slash-commands')
  const leadingSlash = slashProtocol.parseLeadingSlashCommand(text)
  if (!leadingSlash) return { ok: true, control: undefined }
  const { readThreadRuntimeCommands } = await import('./thread-commands')
  const runtime = await readThreadRuntimeCommands(client, userId, latestRunId)
  if (!runtime) return { ok: true, control: undefined }
  if (runtime.harness === 'claude_code' && slashProtocol.isBlockedClaudeCommand(leadingSlash.name, runtime.terminalSlashCommands).blocked) {
    return { ok: false, reason: 'invalid' }
  }
  const cmdLower = leadingSlash.name.toLowerCase()
  if (slashProtocol.isNativeThreadPlanHarness(runtime.harness) && cmdLower === 'plan') {
    return { ok: false, reason: 'invalid' }
  }
  if (cmdLower === 'compact') {
    const instructions = leadingSlash.args.trim().slice(0, 4_000)
    return { ok: true, control: { kind: 'compact', ...(instructions ? { instructions } : {}) } }
  }
  const matched = runtime.commands.find(
    c => c.name.toLowerCase() === cmdLower || c._meta.aliases?.some(a => a.toLowerCase() === cmdLower),
  )
  return { ok: true, control: matched ? { kind: 'slash', name: matched.name, ...(leadingSlash.args ? { args: leadingSlash.args } : {}) } : undefined }
}

/** #2938 (3) + #3333: edit a still-queued message's text and atomically recompute or clear its slash-command control; 'tooLate' once claimed, 'invalid' if edited into a blocked command. */
export async function editQueuedThreadReply(pool: Pool, userId: string, runId: string, messageId: string, text: string) {
  return withFactoryBackgroundWorkspace(pool, userId, { kind: 'run', id: runId }, async () => {
    const chain = await readRunChain(pool, userId, runId)
    if (!chain) throw new ActionFailureError('runNotFound')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const { rows: [locked] } = await drizzle(client).execute<{ status: QueueRow['status']; text: string; issueId: string | null; botId: string | null }>(
        sql`SELECT q.status, q.text, r."issueId", r."botId"
         FROM thread_queued_messages q
         JOIN ${agentRuns} r ON r.id=${runId} AND r."userId"=${userId} AND r."workspaceId"=q."workspaceId"
         WHERE q."rootRunId"=${chain.rootRunId} AND q."userId"=${userId} AND q.id=${messageId} AND q."systemEvent" IS NULL
         FOR UPDATE OF q`,
      )
      if (!locked) {
        const prior = await client.query('SELECT 1 FROM thread_queued_messages WHERE id=$1 AND "userId"=$2 AND "rootRunId"=$3', [messageId, userId, chain.rootRunId])
        await client.query('ROLLBACK')
        if (!prior.rowCount) throw new ActionFailureError('runNotFound')
        return 'tooLate' as const
      }
      if (locked.status !== 'queued') {
        await client.query('ROLLBACK')
        return 'tooLate' as const
      }
      const existingControl = await readQueuedControl(client, userId, messageId)
      const resolved = await resolveEditedQueuedControl(client, userId, chain.latestRunId, text, existingControl)
      if (!resolved.ok) {
        await client.query('ROLLBACK')
        return resolved.reason
      }
      if (!canQueueControl(locked.issueId, resolved.control)) {
        await client.query('ROLLBACK')
        return 'invalid' as const
      }
      await client.query(
        `INSERT INTO coordinator_events (id, "userId", "botId", "issueId", kind, "dedupeKey", payload, tier, "deliveredAt")
         VALUES ($1, $2, $3, $4, 'user_message', $5, $6::jsonb, 'background', now())
         ON CONFLICT ("dedupeKey") DO NOTHING`,
        [crypto.randomUUID(), userId, locked.botId, locked.issueId, originalQueueKey(messageId),
          JSON.stringify({ digest: textDigest(locked.text), control: existingControl })],
      )
      await client.query(`UPDATE thread_queued_messages SET text=$2 WHERE id=$1 AND "userId"=$3 AND status='queued'`, [messageId, text, userId])
      const key = queueControlKey(messageId)
      if (resolved.control) {
        await client.query(
          `INSERT INTO coordinator_events (id, "userId", "botId", "issueId", kind, "dedupeKey", payload, tier, "deliveredAt")
           VALUES ($1, $2, $3, $4, 'user_message', $5, $6::jsonb, 'background', now())
           ON CONFLICT ("dedupeKey") DO UPDATE SET payload = EXCLUDED.payload WHERE coordinator_events."userId" = EXCLUDED."userId"`,
          [crypto.randomUUID(), userId, locked.botId ?? null, locked.issueId ?? null, key, JSON.stringify({ threadQueuedControl: resolved.control })],
        )
      } else {
        await client.query(`DELETE FROM coordinator_events WHERE "userId"=$1 AND "dedupeKey"=$2`, [userId, key])
      }
      await client.query('COMMIT')
      await runChanged(pool, runId)
      return 'edited' as const
    } catch (error) {
      await client.query('ROLLBACK').catch(() => { /* boundary-fallback: preserve primary transaction error if pg connection already dropped */ })
      throw error
    } finally {
      client.release()
    }
  })
}

export async function cancelQueuedThreadReply(pool: Pool, userId: string, runId: string, messageId: string) {
  return withFactoryBackgroundWorkspace(pool, userId, { kind: 'run', id: runId }, async () => {
    const chain = await readRunChain(pool, userId, runId)
    if (!chain) throw new ActionFailureError('runNotFound')
    const { rows: [row] } = await drizzle(pool).execute<Pick<QueueRow,'status'>>(sql`UPDATE thread_queued_messages q SET status='cancelled'
      FROM ${agentRuns} r WHERE r.id=${runId} AND r."userId"=${userId} AND r."workspaceId"=q."workspaceId"
      AND q."rootRunId"=${chain.rootRunId} AND q."userId"=${userId} AND q.id=${messageId} AND q.status IN ('queued','cancelled') AND q."systemEvent" IS NULL
      RETURNING q.status`)
    if (row) { await runChanged(pool, runId); return 'cancelled' as const }
    const prior = await pool.query('SELECT 1 FROM thread_queued_messages WHERE id=$1 AND "userId"=$2 AND "rootRunId"=$3', [messageId, userId, chain.rootRunId])
    if (!prior.rowCount) throw new ActionFailureError('runNotFound')
    return 'tooLate' as const
  })
}

/** A crash after registration or park can lose the after-commit wake. The
 * queue itself is the durable intent. Rotate roots on the recovery
 * sweep so a temporarily unavailable machine cannot starve other threads. */
export async function recoverStandaloneReplies(pool: Pool) {
  const { rows } = await drizzle(pool).execute<{ userId: string; rootRunId: string; claimRunId: string | null }>(sql`
    WITH candidates AS (
      SELECT q."userId",q."rootRunId" ${standaloneReplyCandidates}
        AND coalesce(q."nextSystemAttemptAt",'-infinity')<=now()
      GROUP BY q."userId",q."rootRunId"
      ORDER BY min(coalesce(q."nextSystemAttemptAt",q."createdAt")),q."rootRunId" LIMIT 40
    ), deferred AS (
      UPDATE thread_queued_messages q SET "nextSystemAttemptAt"=now()+interval '60 seconds'
      FROM candidates c WHERE q."rootRunId"=c."rootRunId" AND q."userId"=c."userId"
        AND q."systemEvent" IS NULL AND (q.status='queued' OR (q.status='delivering' AND q."claimMode"='afterRun'))
      RETURNING q."userId",q."rootRunId",q."claimRunId"
    ) SELECT DISTINCT ON ("rootRunId") * FROM deferred ORDER BY "rootRunId","claimRunId" NULLS LAST`)
  const failures: unknown[] = []
  for (const row of rows) {
    try {
      const target = row.claimRunId ?? (await readRunChain(pool, row.userId, row.rootRunId))?.latestRunId
      if (target) await deliverQueuedThreadReply(pool, row.userId, target)
    } catch (error) {
      // All selected roots were deferred together. Give every root its turn.
      failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Standalone reply recovery failed')
  return rows.length
}

/** Retry an admitted event after a host crash using the existing run-recovery wake. */
export async function recoverGitHubThreadEvents(pool: Pool) {
  const { rows } = await drizzle(pool).execute<{ userId: string; rootRunId: string }>(sql`SELECT DISTINCT q."userId",q."rootRunId"
    FROM thread_queued_messages q JOIN ${agentRuns} r ON r.id=q."runId" AND r."userId"=q."userId" AND r."workspaceId"=q."workspaceId"
    JOIN ${agentRuns} root ON root.id=q."rootRunId" AND root."userId"=q."userId" AND root."workspaceId"=q."workspaceId"
    WHERE q."systemEvent" IS NOT NULL AND q.status IN ('queued','delivering')
      AND (root."codexPlanEnabled" IS NOT TRUE OR (q.status='delivering' AND q."nextSystemAttemptAt" IS DISTINCT FROM 'infinity'::timestamptz))
      AND (r."finishedAt" IS NOT NULL OR q.status='delivering')
      AND (q."nextSystemAttemptAt"='infinity' OR coalesce(q."nextSystemAttemptAt",'-infinity')<=now())
    ORDER BY q."rootRunId" LIMIT 40`)
  for (const row of rows) {
    const chain = await readRunChain(pool, row.userId, row.rootRunId)
    if (!chain) {
      await pool.query(`UPDATE thread_queued_messages SET status='cancelled'
        WHERE "rootRunId"=$1 AND "userId"=$2 AND "systemEvent" IS NOT NULL AND status IN ('queued','delivering')`,
      [row.rootRunId, row.userId])
      continue
    }
    await pool.query(`UPDATE thread_queued_messages SET "nextSystemAttemptAt"=now()+interval '60 seconds'
      WHERE "rootRunId"=$1 AND "userId"=$2 AND "systemEvent" IS NOT NULL AND status IN ('queued','delivering')`, [row.rootRunId,row.userId])
    await deliverQueuedThreadReply(pool, row.userId, chain.latestRunId, undefined, row.rootRunId)
  }
  return rows.length
}

/** The terminal receipt is the wake. Serializing claims on the root prevents
 * completion replay and concurrent send-now from admitting the same message. */
export async function deliverQueuedThreadReply(pool: Pool, userId: string, runId: string, sendNowId?: string, systemRoot?: string) {
  // A quota or lease retry has no sent queue receipt of its own. Wake the
  // same standalone Thread without rewriting the original reply's anchor.
  // A fast worker may finish before the host commits registration. Leave
  // the reply editable until registration or lifecycle recovery wakes it.
  const possible = await drizzle(pool).execute<{ hasClaim: boolean }>(sql`SELECT bool_or(q.status='delivering') AS "hasClaim"
    FROM thread_queued_messages q JOIN ${agentRuns} r ON r.id=${runId}
    AND r."userId"=q."userId" AND r."workspaceId"=q."workspaceId" WHERE q."userId"=${userId} AND q.status IN ('queued','delivering')
    AND NOT (q.status='queued' AND q."systemEvent" IS NULL AND r."issueId" IS NULL AND r.thread_id IS NOT NULL
      AND r.status='succeeded' AND r."stopRequestedAt" IS NULL AND EXISTS (
        SELECT 1 FROM thread_machines m WHERE m."runId"=r.id AND m."ownerId"=r."userId"
          AND m."workspaceId"=r."workspaceId" AND m."issueId" IS NULL AND m.state<>'ended'
          AND (m."workerLeaseId" IS NOT NULL OR m."workerLeaseUntil">now() OR m.state='starting'
            OR (m.state='running' AND m.lifecycle->>'phase' IN ('pause_failed','needs_reconciliation','provisioning')))))
    AND (q."claimRunId"=${runId} OR q."runId"=${runId} OR (q."systemEvent" IS NOT NULL AND q."rootRunId"=${systemRoot ?? null})
      OR (q."systemEvent" IS NULL AND r."issueId" IS NULL AND EXISTS (
        SELECT 1 FROM ${agentRuns} root WHERE root.id=q."rootRunId" AND root.thread_id=r.thread_id
          AND root."userId"=r."userId" AND root."workspaceId"=r."workspaceId" AND root."issueId" IS NULL))
      OR EXISTS (SELECT 1 FROM thread_queued_messages previous WHERE previous."rootRunId"=q."rootRunId"
      AND previous."sentRunId"=${runId})) GROUP BY q."userId"`)
  if (!possible.rowCount) return false
  return withFactoryBackgroundWorkspace(pool, userId, { kind: 'run', id: runId }, async () => {
    const chain = await readRunChain(pool, userId, runId)
    if (!chain) return false
    if (sendNowId && chain.codexPlanEnabled) return false
    const recoverOnly = !sendNowId && (chain.latestRunId !== runId || isActive(chain.attempts.at(-1)?.status))
    // Stop wins even when a delayed success races its acknowledgement.
    // A later explicit turn can already have queued new input of its own.
    const failedThrough = !sendNowId && !recoverOnly && chain.attempts.at(-1)?.status !== 'succeeded'
      ? chain.attempts.length - 1
      : chain.attempts.findLastIndex(attempt => attempt.stopRequestedAt || attempt.status === 'stopped' || attempt.status === 'cancelled')
    if (failedThrough >= 0) {
      const held = await pool.query(`UPDATE thread_queued_messages SET status='failed',"failureCode"='threadDeliveryUnavailable'
        WHERE "userId"=$1 AND "rootRunId"=$2 AND "runId"=ANY($3::uuid[]) AND status='queued' AND "systemEvent" IS NULL RETURNING id`,
      [userId, chain.rootRunId, chain.attempts.slice(0, failedThrough + 1).map(attempt => attempt.runId)])
      if (held.rowCount) await runChanged(pool, runId)
    }
    if (recoverOnly && !possible.rows[0]?.hasClaim) return false
    const client = await pool.connect()
    let claimed: QueueRow | undefined
    try {
      await client.query('BEGIN')
      const { rows: [root] } = await drizzle(client).execute<{ workspaceId: string; threadReplacedBy: string | null; codexPlanEnabled: boolean }>(
        sql`SELECT "workspaceId","threadReplacedBy","codexPlanEnabled" FROM ${agentRuns} WHERE id=${chain.rootRunId} AND "userId"=${userId} FOR UPDATE`)
      if (!root || root.threadReplacedBy) throw new ActionFailureError('threadReplaced')
      // A process may disappear after claiming or after the host admitted a
      // continuation. Reuse the claim's exact request, target and mode. The
      // ordinary submission receipt fences competing replays.
      const { rows: [inFlight] } = await client.query<QueueRow>(
        `SELECT * FROM thread_queued_messages WHERE "userId"=$1 AND "workspaceId"=$2 AND "rootRunId"=$3
           AND status='delivering' ORDER BY "createdAt",id LIMIT 1`, [userId, root.workspaceId, chain.rootRunId])
      if (inFlight && (!sendNowId || inFlight.id === sendNowId)) claimed = inFlight
      else if (!inFlight && !recoverOnly) {
        // A competing wake can commit a successor and clear its claim while
        // we wait on the root. Leave the next message for that new turn.
        const current = await readRunChain(client, userId, chain.rootRunId)
        if (current?.latestRunId !== chain.latestRunId) {
          await client.query('ROLLBACK')
          return false
        }
        // Compaction cannot run as an active-turn steer; leave it queued for post-turn delivery instead of claiming and failing it.
        if (sendNowId) {
          const pendingControl = await readQueuedControl(client, userId, sendNowId)
          if (pendingControl?.kind === 'compact') throw new ActionFailureError('threadDeliveryUnavailable')
        }
        // A concurrent explicit restart may have appended input after our
        // chain read. Only claim owner messages from the observed turns.
        const eligibleRuns = chain.attempts.slice(failedThrough + 1).map(attempt => attempt.runId)
        const { rows } = await client.query<QueueRow>(`UPDATE thread_queued_messages SET status='delivering',"claimRunId"=$5,"claimMode"=$6
          WHERE status='queued' AND id=(SELECT id FROM thread_queued_messages q WHERE q."userId"=$1 AND q."workspaceId"=$2 AND q."rootRunId"=$3
            AND q.status='queued' AND ($4::uuid IS NULL OR (q.id=$4 AND q."systemEvent" IS NULL))
            AND (q."systemEvent" IS NOT NULL OR q."runId"=ANY($8::uuid[]))
            AND ($7::boolean IS NOT TRUE OR q."systemEvent" IS NULL) ORDER BY q."createdAt",q.id LIMIT 1) RETURNING *`,
          [userId, root.workspaceId, chain.rootRunId, sendNowId ?? null, chain.latestRunId, sendNowId ? 'steer' : 'afterRun', root.codexPlanEnabled, eligibleRuns])
        claimed = rows[0]
      }
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
    if (!claimed) return false
    try {
      const { sendThreadMessage } = await import('./thread-continue')
      // The worker cannot answer questions or promote a queued message into
      // a replacement request. Recheck the exact run under ordinary admission.
      if (!claimed.claimRunId || !claimed.claimMode) throw new ActionFailureError('threadRecoveryUnavailable')
      const queuedControl = await readQueuedControl(pool, userId, claimed.id)
      const event = claimed.systemEvent ? githubThreadEventSchema.parse(claimed.systemEvent) : undefined
      if (event && !await (await import('./eve/thread-pr-subscriptions')).canDeliverQueuedGitHubEvent(userId, claimed.rootRunId, event)) {
        await pool.query("UPDATE thread_queued_messages SET status='cancelled' WHERE id=$1 AND status='delivering'", [claimed.id])
        return false
      }
      const sent = await sendThreadMessage(userId, claimed.claimRunId, claimed.text,
        event ? { source: 'orchestrator' } : 'user', event ? factoryEventId('github-thread-admission', `${claimed.id}:${claimed.claimRunId}`) : claimed.id,
        claimed.claimMode, undefined, queuedControl, undefined, event)
      await pool.query("UPDATE thread_queued_messages SET status='sent',\"sentRunId\"=$2 WHERE id=$1 AND status='delivering'", [claimed.id, sent.runId])
    } catch (error) {
      // Another replay can be between admission and writing its outcome.
      // Preserve that in-flight claim until its host receipt can be recovered.
      if (error instanceof Error && error.message === 'threadSubmissionOutcomeUnconfirmed') return false
      if (error instanceof StandaloneMachineBusy) return false
      // A write failure may follow a successful dispatch. Leave the claim
      // recoverable until its immutable submission outcome can be checked.
      if (!(error instanceof ActionFailureError) && (claimed.systemEvent || claimed.claimMode === 'afterRun')) throw error
      if (claimed.systemEvent && error instanceof ActionFailureError && error.code === 'threadPlanChanged') {
        // Keep the claim and its admission key. Another worker can be about
        // to confirm this same claim after the owner deselects Plan.
        await pool.query(`UPDATE thread_queued_messages SET "nextSystemAttemptAt"='infinity'
          WHERE id=$1 AND status='delivering' AND "claimRunId"=$2`, [claimed.id, claimed.claimRunId])
        return false
      }
      if (claimed.systemEvent && error instanceof ActionFailureError && ['threadReplaced','threadCannotContinue'].includes(error.code)) {
        const head = await readRunChain(pool, userId, claimed.rootRunId)
        if (head?.rootRunId === claimed.rootRunId && head.latestRunId !== claimed.claimRunId) {
          await pool.query(`UPDATE thread_queued_messages SET status='queued',"claimRunId"=NULL,"claimMode"=NULL,"nextSystemAttemptAt"=now()
            WHERE id=$1 AND status='delivering' AND "claimRunId"=$2`, [claimed.id, claimed.claimRunId])
          armDueTimerSoon('run-recovery')
          return false
        }
      }
      const failure = error instanceof ActionFailureError ? error.code : 'threadRecoveryUnavailable'
      await pool.query(`UPDATE thread_queued_messages SET status='failed',"failureCode"=$2 WHERE id=$1 AND status='delivering'`,
        [claimed.id, failure])
      if (failure === 'threadReplaced' && claimed.claimMode === 'afterRun' && !claimed.systemEvent) return false
      throw error
    } finally { await runChanged(pool, chain.latestRunId) }
    return true
  })
}

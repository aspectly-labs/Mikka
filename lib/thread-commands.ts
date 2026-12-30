import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import {
  availableCommandsChunkDataSchema,
  isBlockedClaudeCommand,
  isNativeClaudeGoalCommand,
  isNativeThreadPlanHarness,
  isThreadPlanCommand,
  mergeAvailableCommands,
  mikkaHostCommands,
  normalizeClaudeCommands,
  normalizeCodexCommands,
  normalizeEveCommands,
  parseLeadingSlashCommand,
  type AvailableCommand,
  type AvailableCommandsChunkData,
  type SystemEventData,
} from '@mikka/protocol/slash-commands'
import { pool as defaultPool } from '@/lib/db'
import type { Harness } from '@mikka/protocol/harness'
import { agentRuns, runChunks } from '@/lib/db/schema'
import { isReadOnlyForHuman } from '@/lib/issue-threads'
import { readHumanControlTarget } from '@/lib/tenant-data/thread-bindings'
import { readThreadRunIds } from '@/lib/threads/read'
import { UNFINISHED_RUN_STATUSES } from '@/lib/agent-run-statuses'
import { ActionFailureError } from '@/lib/action-error'

type ThreadDatabase = Pool | PoolClient

export interface ThreadRuntimeCommands {
  harness: Harness
  commands: AvailableCommand[]
  terminalSlashCommands: string[]
  discovered: boolean
  active: boolean
  hasTask: boolean
  canPlan: boolean
  latestRunId: string
  rootRunId: string
}

/** The command catalogue belongs to the thread, outside its paged transcript. */
export async function readLatestThreadCommandPayload(
  database: ThreadDatabase,
  ownerId: string,
  runIds: string[],
): Promise<AvailableCommandsChunkData | null> {
  const ids = sql.param(runIds)
  const { rows: [latest] } = await drizzle(database).execute<{ chunk: Record<string, unknown> }>(
    sql`SELECT c.chunk FROM ${runChunks} c JOIN ${agentRuns} r ON r.id=c."runId"
     WHERE c."runId" = ANY(${ids}::uuid[]) AND r."userId"=${ownerId} AND r."deletedAt" IS NULL
       AND c.chunk->>'type' = 'data-available-commands'
     ORDER BY array_position(${ids}::uuid[], c."runId") DESC, c.seq DESC LIMIT 1`,
  )
  const parsed = availableCommandsChunkDataSchema.safeParse(latest?.chunk?.data)
  return parsed.success ? parsed.data : null
}

/**
 * Read the latest runtime-reported slash commands (`data-available-commands`)
 * across a thread's run chain.
 */
export async function readThreadRuntimeCommands(
  database: ThreadDatabase,
  userId: string,
  runId: string,
): Promise<ThreadRuntimeCommands | null> {
  const thread = await readThreadRunIds(database, userId, runId)
  if (!thread) return null
  const { runIds, rootRunId } = thread
  const latestRunId = runIds.at(-1)!
  const meta = await readHumanControlTarget(drizzle(database), userId, latestRunId, rootRunId)
  if (!meta) return null
  const { harness } = meta
  const payload = await readLatestThreadCommandPayload(database, userId, runIds)
  const active = UNFINISHED_RUN_STATUSES.some(status => status === meta.status)
  const nativePlan = harness === 'codex' || (harness === 'claude_code' && payload?.harness === harness &&
    payload.commands.some(command => command._meta.source === 'mikka' && isThreadPlanCommand(command)))
  const canPlan = nativePlan && Boolean(meta.issueId && meta.planRepository) && !isReadOnlyForHuman(meta) && !active && !meta.stopRequestedAt
  const matched = payload?.harness === harness ? payload : null
  const commands = matched
    ? matched.commands
    : harness === 'codex'
      ? normalizeCodexCommands()
      : harness === 'claude_code'
        ? normalizeClaudeCommands({})
        : []
  return {
    harness,
    commands,
    terminalSlashCommands: matched?.terminalSlashCommands ?? [],
    discovered: Boolean(matched),
    active,
    hasTask: Boolean(meta.issueId),
    canPlan,
    latestRunId,
    rootRunId,
  }
}

/**
 * Full merged `/` menu for a coding thread: Mikka host commands (winning over
 * duplicates) + runtime-reported harness, skill, and MCP commands.
 */
export async function readThreadAvailableCommands(
  database: ThreadDatabase,
  userId: string,
  runId: string,
): Promise<{
  harness: Harness
  commands: AvailableCommand[]
  discovering: boolean
  terminalSlashCommands: string[]
} | null> {
  const runtime = await readThreadRuntimeCommands(database, userId, runId)
  if (!runtime) return null
  const host = mikkaHostCommands({
    threadSurface: 'coding',
    canStop: runtime.active,
    hasTask: runtime.hasTask,
  })
  return {
    harness: runtime.harness,
    commands: mergeAvailableCommands(host, runtime.commands.filter(command => !isThreadPlanCommand(command) || runtime.canPlan)),
    discovering: !runtime.discovered && runtime.active,
    terminalSlashCommands: runtime.terminalSlashCommands,
  }
}

/** Save the choice on the owner's thread root, independent of any one turn. */
export async function setThreadCodexPlanSelection(
  database: ThreadDatabase,
  userId: string,
  runId: string,
  enabled: boolean,
) {
  const runtime = await readThreadRuntimeCommands(database, userId, runId)
  if (!runtime) throw new ActionFailureError('runNotFound')
  if (enabled && (!runtime.canPlan || !runtime.commands.some(isThreadPlanCommand))) {
    throw new ActionFailureError('threadDeliveryUnavailable')
  }
  const { rowCount } = await drizzle(database).execute(
    sql`UPDATE ${agentRuns} SET "codexPlanEnabled"=${enabled}
        WHERE id=${runtime.rootRunId} AND "userId"=${userId} AND "deletedAt" IS NULL AND "threadReplacedBy" IS NULL`,
  )
  if (!rowCount) throw new ActionFailureError('runNotFound')
  const { threadChanged } = await import('@/lib/live/panels')
  await threadChanged(database, runtime.rootRunId)
  if (runtime.latestRunId !== runtime.rootRunId) await threadChanged(database, runtime.latestRunId)
  if (!enabled) (await import('@/lib/due-timer')).armDueTimerSoon('run-recovery')
  return { enabled }
}

/** Revalidate capabilities independently of the selection saved on the root. */
export async function prepareSelectedCodexPlan(
  database: ThreadDatabase,
  userId: string,
  runId: string,
  task: string,
): Promise<import('@/lib/thread-continue').ThreadMessageControl> {
  const runtime = await readThreadRuntimeCommands(database, userId, runId)
  if (!runtime?.canPlan || runtime.latestRunId !== runId || !runtime.commands.some(isThreadPlanCommand)) {
    throw new ActionFailureError('threadDeliveryUnavailable')
  }
  return { kind: 'plan', task }
}

/**
 * Full merged `/` menu for an Eve Bot / Coordinator chat: Mikka host commands
 * + Eve session & capability commands + the user's enabled installed skills.
 */
export async function readBotAvailableCommands(
  database: Pick<Pool, 'query'>,
  userId: string,
): Promise<{ harness: 'eve'; commands: AvailableCommand[]; discovering: false }> {
  const { rows } = await database.query<{ slug: string; name: string }>(
    `SELECT slug, name FROM personal_skills WHERE user_id=$1 AND enabled=true ORDER BY created_at, id LIMIT 100`,
    [userId],
  ).catch(() => ({ rows: [] as { slug: string; name: string }[] }))
  const skills = rows
    .filter(r => r.slug?.trim())
    .map(r => ({ name: r.slug.trim(), description: r.name?.trim() || '' }))
  const host = mikkaHostCommands({ threadSurface: 'bot', canStop: true, hasTask: false, botPlan: true })
  return {
    harness: 'eve',
    commands: mergeAvailableCommands(host, normalizeEveCommands(skills)),
    discovering: false,
  }
}

/**
 * Append a durable host-emitted system event to a thread and notify live subscribers
 * (used for blocked slash-command notices and inline side notes).
 *
 * Stored as a paired `coordinator_events` payload + `run_messages` row (never in
 * `run_chunks`) so host inserts cannot collide with daemon-allocated `run_chunks.seq`.
 */
export async function appendThreadSystemEvent(runId: string, userId: string, data: SystemEventData): Promise<void> {
  const client = await defaultPool.connect()
  try {
    await client.query('BEGIN')
    const { rows: [run] } = await client.query<{ issueId: string | null; botId: string | null }>(
      `SELECT "issueId", "botId" FROM agent_runs WHERE id=$1 AND "userId"=$2`,
      [runId, userId],
    )
    if (!run) {
      await client.query('ROLLBACK')
      return
    }
    const eventId = crypto.randomUUID()
    await client.query(
      `INSERT INTO coordinator_events (id, "userId", "botId", "issueId", kind, "dedupeKey", payload, tier, "deliveredAt")
       VALUES ($1, $2, $3, $4, 'user_message', $5, $6::jsonb, 'background', now())`,
      [eventId, userId, run.botId ?? null, run.issueId ?? null, `thread-system-event:${eventId}`, JSON.stringify({ threadSystemEvent: data })],
    )
    await client.query(
      `INSERT INTO run_messages (id, "runId", "userId", text, origin, "mailboxWakeDepth", "deliveredAt")
       VALUES ($1, $2, $3, '', 'peer', -1, now())`,
      [eventId, runId, userId],
    )
    const { threadChanged } = await import('@/lib/live/panels')
    await threadChanged(client, runId)
    await client.query('COMMIT')
  } catch (error) {
    // boundary-fallback: preserve primary transaction error if PostgreSQL connection already closed before ROLLBACK
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TERMINAL_FAILED_SIDE_STATUSES = new Set(['failed', 'stopped', 'cancelled', 'canceled', 'timed_out'])

/**
 * Resolve live status, answer, or error for any `side_note` system events
 * against the real durable `agent_runs` side chain (+ latest assistant text
 * chunk fallback when `lastReply`/`report.summary` is absent). Scoped strictly
 * to the thread owner's runs (`"userId"=$ownerId`).
 */
export async function enrichSideNoteEvents<T extends { sourceRunId?: string | null; systemEvent?: SystemEventData }>(
  database: ThreadDatabase,
  ownerUserId: string,
  items: T[],
): Promise<T[]> {
  items = await (await import('./thread-side-answers')).readSideAnswers(database, ownerUserId, items)
  const sideRunIds = [...new Set(
    items.flatMap(item => item.systemEvent?.kind === 'side_note' && typeof item.systemEvent.sideRunId === 'string' && UUID_RE.test(item.systemEvent.sideRunId)
      ? [item.systemEvent.sideRunId]
      : []),
  )]
  if (!sideRunIds.length) return items
  const ids = sql.param(sideRunIds)
  const { rows } = await drizzle(database).execute<{
    rootSideId: string
    latestRunId: string
    status: string
    lastReply: string | null
    summary: string | null
    error: string | null
    stopReason: string | null
  }>(sql`SELECT root.id::text AS "rootSideId", latest.id::text AS "latestRunId", latest.status,
            latest."lastReply", latest.report->>'summary' AS summary, latest.error, latest."stopReason"
     FROM ${agentRuns} root
     CROSS JOIN LATERAL (
       SELECT r.id, r.status, r."lastReply", r.report, r.error, r."stopReason"
       FROM ${agentRuns} r
       WHERE r.id = root.id
          OR (root.thread_id IS NOT NULL AND r.thread_id = root.thread_id
              AND r."userId" = root."userId"
              AND r."workspaceId" IS NOT DISTINCT FROM root."workspaceId"
              AND r."issueId" IS NOT DISTINCT FROM root."issueId"
              AND r."deletedAt" IS NULL AND r.kind <> 'group_chat')
       ORDER BY (r.id = root.id), r."createdAt" DESC, r.id DESC LIMIT 1
     ) latest
     WHERE root.id = ANY(${ids}::uuid[]) AND root."userId" = ${ownerUserId} AND root."deletedAt" IS NULL`)
  const bySideId = new Map(rows.map(row => [row.rootSideId, row]))
  const needChunkRunIds = rows
    .filter(row => row.status === 'succeeded' && !row.lastReply?.trim() && !row.summary?.trim())
    .map(row => row.latestRunId)
  const chunkAnswerByRun = new Map<string, string>()
  if (needChunkRunIds.length) {
    const { rows: chunkRows } = await database.query<{ runId: string; text: string }>(
      `SELECT "runId"::text,
              string_agg(coalesce(chunk->>'delta', chunk->>'text', ''), '' ORDER BY seq) AS text
       FROM run_chunks
       WHERE "runId" = ANY($1::uuid[]) AND chunk->>'type' IN ('text-delta', 'text')
       GROUP BY "runId"`,
      [needChunkRunIds],
    )
    for (const row of chunkRows) {
      const trimmed = row.text?.trim()
      if (trimmed) chunkAnswerByRun.set(row.runId, trimmed)
    }
  }
  return items.map(item => {
    if (item.systemEvent?.kind !== 'side_note' || !item.systemEvent.sideRunId) return item
    const resolved = bySideId.get(item.systemEvent.sideRunId)
    if (!resolved) return item
    if (resolved.status === 'succeeded') {
      const answerText = (resolved.lastReply?.trim() || resolved.summary?.trim() || chunkAnswerByRun.get(resolved.latestRunId) || '').slice(0, 4_000)
      return {
        ...item,
        systemEvent: {
          ...item.systemEvent,
          status: 'answered' as const,
          ...(answerText ? { answer: answerText } : {}),
          error: undefined,
        },
      }
    }
    if (TERMINAL_FAILED_SIDE_STATUSES.has(resolved.status)) {
      const errText = (resolved.error?.trim() || resolved.stopReason?.trim() || resolved.status).slice(0, 1_000)
      return {
        ...item,
        systemEvent: {
          ...item.systemEvent,
          status: 'failed' as const,
          error: errText,
        },
      }
    }
    return {
      ...item,
      systemEvent: {
        ...item.systemEvent,
        status: 'pending' as const,
        error: undefined,
      },
    }
  })
}

export type PreparedThreadSlashMessage =
  | {
      kind: 'blocked'
      runId: string
      blocked: {
        command: string
        originalText: string
        validCommands: string[]
        reason: 'dangerous_passthrough' | 'terminal_only' | 'host_owned'
      }
    }
  | {
      kind: 'send'
      control: import('@/lib/thread-continue').ThreadMessageControl | undefined
      runtime: ThreadRuntimeCommands | null
    }

/**
 * Shared server-side slash-command & skill preflight used by both Web RPC
 * (`sendIssueThreadMessage`) and Mobile REST (`POST /api/mobile/threads/[id]`).
 * Blocks dangerous/terminal/host-owned Claude commands with a durable
 * `command_blocked` event, routes `/compact` and allowed runtime slash commands
 * via typed `control`, and honors explicit `sendAsText` (`client_composed`).
 */
export async function prepareThreadSlashMessage(
  database: ThreadDatabase,
  userId: string,
  runId: string,
  text: string,
  options?: { sendAsText?: boolean; hasSkillMentions?: boolean },
): Promise<PreparedThreadSlashMessage> {
  const sendAsText = Boolean(options?.sendAsText)
  const leadingSlash = !sendAsText ? parseLeadingSlashCommand(text) : null
  const hasSkillSignal = Boolean(
    !sendAsText &&
    (options?.hasSkillMentions || /\$[a-z][a-z0-9-]*/.test(text)),
  )
  let runtime: ThreadRuntimeCommands | null = null
  if (leadingSlash || hasSkillSignal) {
    runtime = await readThreadRuntimeCommands(database, userId, runId)
  }
  if (sendAsText) {
    return { kind: 'send', control: { kind: 'client_composed' }, runtime }
  }
  let control: import('@/lib/thread-continue').ThreadMessageControl | undefined
  if (leadingSlash && runtime) {
    const cmdLower = leadingSlash.name.toLowerCase()
    if (cmdLower === 'plan' && isNativeThreadPlanHarness(runtime.harness)) {
      if (!leadingSlash.args) throw new ActionFailureError('planTaskRequired')
      if (!runtime.canPlan || !runtime.commands.some(isThreadPlanCommand)) {
        throw new ActionFailureError('threadDeliveryUnavailable')
      }
      return { kind: 'send', control: { kind: 'plan', task: leadingSlash.args }, runtime }
    }
    if (runtime.harness === 'claude_code') {
      const blockedCheck = isBlockedClaudeCommand(leadingSlash.name, runtime.terminalSlashCommands)
      if (blockedCheck.blocked) {
        const blocked = {
          command: blockedCheck.canonical,
          originalText: text,
          validCommands: runtime.commands.map(c => c.name),
          reason: blockedCheck.reason,
        }
        await appendThreadSystemEvent(runtime.latestRunId, userId, { kind: 'command_blocked', ...blocked })
        return { kind: 'blocked', runId: runtime.latestRunId, blocked }
      }
    }
    if (cmdLower === 'compact') {
      const instructions = leadingSlash.args.trim().slice(0, 4_000)
      control = { kind: 'compact', ...(instructions ? { instructions } : {}) }
    } else {
      const matchedRuntime = runtime.commands.find(
        c => c.name.toLowerCase() === cmdLower || c._meta.aliases?.some(a => a.toLowerCase() === cmdLower),
      )
      if (runtime.harness === 'claude_code' && cmdLower === 'goal' && !isNativeClaudeGoalCommand(matchedRuntime))
        throw new ActionFailureError('threadDeliveryUnavailable')
      if (matchedRuntime) {
        control = {
          kind: 'slash',
          name: matchedRuntime.name,
          ...(leadingSlash.args ? { args: leadingSlash.args } : {}),
        }
      }
    }
  }
  return { kind: 'send', control, runtime }
}


import { runMessageContext } from './run-message-prompt'
import 'server-only'
import { createHash, randomBytes } from 'node:crypto'
import { and, asc, eq, notInArray, or, sql, getTableColumns, inArray, isNull } from 'drizzle-orm'
import { db, pool } from '@/lib/db'
import { cloudDeviceScopeAllows } from '@/lib/device-token-scope'
import { z } from 'zod'
import { agentRuns, deviceTokens, devices, runGoalProgress, runMessages } from '@/lib/db/schema'
import type { RunCommand } from '@mikka/protocol/device'
import type { DeviceCommandKind } from '@/lib/device-management'
import { deviceRequestCaller } from '@/lib/device-request-context'
import { ackMailboxNotices, pendingMailboxNotices } from '@/lib/device-mailbox-notices'
import { freeDeviceSlots } from '@/lib/device-capacity'
import { UNFINISHED_RUN_STATUSES } from './agent-run-statuses'
import { reviewFeedback, type ReviewSource } from './coding-workspace/diff/feedback'

/**
 * Sentinel for the account-wide device registration response and the
 * personal mailbox. A task's workspace comes from its authorized assignment.
 */
export const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001'

/**
 * A run the server took back from this device: its lease ended (a closed
 * session, a revocation) and it is still leased or was reclaimed as lost.
 * A daemon that reconnects within its local grace still holds such a run;
 * the commands read hands it a `stop` (decision 2026-11-17-2215, which
 * replaced the heartbeat's `revoked` list). Bounded to recent lease ends: a
 * daemon past its local grace has stopped the run itself.
 */
const TAKEN_BACK_WINDOW = '10 minutes'
const DEVICE_WORK_RUN_LIMIT = 500
const takenBackSql = (alias: string) => `(${alias}."leaseExpiresAt"<=now() AND ${alias}."leaseExpiresAt">now()-interval '${TAKEN_BACK_WINDOW}'
  AND (${alias}.status IN ('preparing','running','paused','waiting_input','finishing') OR ${alias}."stopReason"='device_lost'))`

export function newDeviceToken(): string {
  return `orv_${randomBytes(32).toString('base64url')}`
}

/** Only the hash is stored; a stolen database yields no usable token. */
export function hashDeviceToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Claim token, an unbound run, or a live sibling on the same bound device. */
export function admitsRunDeviceTokenSql(run: string, token: string) {
  return `(${run}."deviceTokenId" IS NULL OR ${run}."deviceTokenId"=${token} OR EXISTS (
    SELECT 1 FROM device_tokens claimed JOIN device_tokens live ON live.id=${token}
    WHERE claimed.id=${run}."deviceTokenId" AND live."userId"=${run}."userId"
      AND live."boundDeviceId"=${run}."deviceId"
      AND live."boundDeviceId" IS NOT DISTINCT FROM claimed."boundDeviceId"
      AND live."revokedAt" IS NULL AND (live."expiresAt" IS NULL OR live."expiresAt">clock_timestamp())))`
}

/** Used by both the manual token action and the browser device grant. */
export async function issueDeviceToken(userId: string, name = ''): Promise<string> {
  const token = newDeviceToken()
  await db.insert(deviceTokens).values({
    id: crypto.randomUUID(), userId, name, tokenHash: hashDeviceToken(token),
  })
  return token
}

export interface DeviceCaller {
  userId: string
  tokenId: string
  scopeDeviceId?: string
  scopeWorkspaceId?: string
  /** A removed local credential can only deliver its uninstall receipt. */
  removingDeviceId?: string
}

/**
 * The daemon authenticates with `Authorization: Bearer <device token>`.
 * `null` means the token is missing, unknown or revoked.
 */
export async function authenticateDevice(request: Request): Promise<DeviceCaller | null> {
  const admitted = deviceRequestCaller.getStore()
  if (admitted) return admitted
  const header = request.headers.get('authorization') ?? ''
  if (!header.startsWith('Bearer ')) return null
  const token = header.slice('Bearer '.length).trim()
  if (!token) return null
  const [row] = await db
    .select({ id: deviceTokens.id, userId: deviceTokens.userId, lastUsedAt: deviceTokens.lastUsedAt, boundDeviceId: deviceTokens.boundDeviceId, boundWorkspaceId: deviceTokens.boundWorkspaceId, expiresAt: deviceTokens.expiresAt })
    .from(deviceTokens)
    .where(and(eq(deviceTokens.tokenHash, hashDeviceToken(token)), isNull(deviceTokens.revokedAt)))
    .limit(1)
  if (!row) return null
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return null
  let removingDeviceId: string | undefined
  if (row.expiresAt && !row.boundDeviceId && !row.boundWorkspaceId) {
    const removed = await pool.query<{ id: string }>(`SELECT d.id FROM device_token_devices t JOIN devices d ON d.id=t."deviceId"
      WHERE t."tokenId"=$1 AND d."ownerId"=$2 AND d."removedAt" IS NOT NULL`, [row.id, row.userId])
    if (removed.rowCount) {
      // Only the device's report can deliver its uninstall receipt (app/v1/devices/[deviceId]/report).
      const path = new URL(request.url).pathname.replace(/^\/mikka(?=\/)/, '')
      const report = /^\/v1\/devices\/([^/]+)\/report$/.exec(path)
      if (request.method !== 'POST' || !report || !removed.rows.some(device => device.id === report[1])) return null
      removingDeviceId = report[1]
    }
  }
  if (row.boundDeviceId || row.boundWorkspaceId) {
    if (!row.boundDeviceId || !row.boundWorkspaceId || !row.expiresAt) return null
    const machine = await pool.query(`SELECT 1 FROM (SELECT "deviceId","workspaceId","ownerId" FROM cloud_machines UNION ALL SELECT "deviceId","workspaceId","ownerId" FROM thread_machines WHERE state <> 'ended') m JOIN devices d ON d.id=m."deviceId" WHERE m."deviceId"=$1 AND m."workspaceId"=$2 AND m."ownerId"=$3 AND d."ownerId"=$3 AND d.kind=$4`, [row.boundDeviceId, row.boundWorkspaceId, row.userId, 'cloud'])
    if (!machine.rowCount) return null
    const allowed = await cloudDeviceScopeAllows(request, row.boundDeviceId, async (runId, deviceId) => {
      if (!z.uuid().safeParse(runId).success) return false
      const [run] = await db.select({ id: agentRuns.id }).from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, row.userId), eq(agentRuns.deviceId, deviceId))).limit(1)
      return Boolean(run)
    })
    if (!allowed) return null
  }
  // One write a minute is enough to show that a token is still in use.
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
    await db.update(deviceTokens).set({ lastUsedAt: new Date() }).where(and(eq(deviceTokens.id, row.id), isNull(deviceTokens.revokedAt)))
  }
  return { userId: row.userId, tokenId: row.id, ...(row.boundDeviceId && row.boundWorkspaceId ? { scopeDeviceId: row.boundDeviceId, scopeWorkspaceId: row.boundWorkspaceId } : {}), ...(removingDeviceId ? { removingDeviceId } : {}) }
}

export type OwnedDevice = { id: string; enabled: boolean }

type LocalDeviceAuthorityResult =
  | { ok: true; device: OwnedDevice; actsAsLocal: boolean }
  | { ok: false; reason: 'unknown_device' | 'not_local_device' | 'device_disabled' }

type AuthorizeLocalDeviceOptions = {
  requireEnabled?: boolean
  requireLocalIdentity?: boolean
}

/** Whether the caller owns this (not removed) device, reading only what a daemon poll needs. */
async function ownsDevice(deviceId: string, userId: string): Promise<OwnedDevice | null> {
  if (!z.uuid().safeParse(deviceId).success) return null
  const [row] = await db
    .select({ id: devices.id, enabled: devices.enabled })
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.ownerId, userId), isNull(devices.removedAt)))
    .limit(1)
  return row ?? null
}

const { harnesses: _harnesses, computerUse: _computerUse, updateFailure: _updateFailure, ...deviceColumns } = getTableColumns(devices)

/**
 * A removed device (a tombstone kept for run history) is no longer owned.
 * Almost every daemon request asks, so the large report columns (harnesses,
 * computerUse, updateFailure) are left out; ownedDeviceWithReport reads them.
 */
export async function ownedDevice(deviceId: string, userId: string) {
  const [row] = await db
    .select(deviceColumns)
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.ownerId, userId), isNull(devices.removedAt)))
    .limit(1)
  return row ?? null
}

/** ownedDevice with the daemon's whole report, for the routes that check its harnesses. */
export async function ownedDeviceWithReport(deviceId: string, userId: string) {
  const [row] = await db
    .select()
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.ownerId, userId), isNull(devices.removedAt)))
    .limit(1)
  return row ?? null
}

/**
 * Whether the caller owns this (not removed) device; if so, records that this
 * credential acts as it, so removing the device revokes the credential
 * (lib/device-removal.ts). The device row is read FOR SHARE: a concurrent
 * removal commits first and the device then counts as unknown.
 */
export async function linkDeviceToken(caller: Pick<DeviceCaller, 'userId' | 'tokenId'>, deviceId: string): Promise<boolean> {
  if (!z.uuid().safeParse(deviceId).success) return false
  const { rows } = await pool.query(`WITH d AS (
      SELECT id FROM devices WHERE id=$1 AND "ownerId"=$2 AND "removedAt" IS NULL FOR SHARE
    ), linked AS (
      INSERT INTO device_token_devices ("tokenId","deviceId","userId")
      SELECT $3, id, $2 FROM d
      ON CONFLICT DO NOTHING
    ) SELECT id FROM d`, [deviceId, caller.userId, caller.tokenId])
  return rows.length > 0
}

/**
 * Whether this credential is the one that acts as the device, not merely another
 * credential on the same account. Decrypted configuration a person selected for one
 * device goes only to that device (`linkDeviceToken` records the pair on register,
 * heartbeat and report).
 */
async function tokenActsAsDevice(caller: Pick<DeviceCaller, 'userId' | 'tokenId'>, deviceId: string): Promise<boolean> {
  if (!z.uuid().safeParse(deviceId).success) return false
  const { rowCount } = await pool.query('SELECT 1 FROM device_token_devices WHERE "tokenId"=$1 AND "deviceId"=$2 AND "userId"=$3',
    [caller.tokenId, deviceId, caller.userId])
  return Boolean(rowCount)
}

/** Whether `caller` may act on `deviceId`: never a removing-device token, and cloud tokens only for their bound device. */
export function callerMatchesDeviceScope(caller: DeviceCaller, deviceId: string): boolean {
  if (caller.removingDeviceId) return false
  return !caller.scopeDeviceId || caller.scopeDeviceId === deviceId
}

/** Single-source local-device identity check: paired credential, never cloud-scoped or removing. */
export async function actsAsLocalDevice(caller: DeviceCaller, deviceId: string): Promise<boolean> {
  if (caller.scopeDeviceId || caller.removingDeviceId) return false
  return tokenActsAsDevice(caller, deviceId)
}

/** Owned-device check that queries DB first so `withDeviceRoute`'s authority fence rejects revoked tokens (401). */
export async function requireOwnedDevice(caller: DeviceCaller, deviceId: string): Promise<OwnedDevice | null> {
  const device = await ownsDevice(deviceId, caller.userId)
  if (!device || !callerMatchesDeviceScope(caller, deviceId)) return null
  return device
}

/** Single-source local-device authority check; executes `requireOwnedDevice` first to preserve DB fence ordering. */
export async function authorizeLocalDevice(
  caller: DeviceCaller,
  deviceId: string,
  options: AuthorizeLocalDeviceOptions = {},
): Promise<LocalDeviceAuthorityResult> {
  const { requireEnabled = true, requireLocalIdentity = true } = options
  const device = await requireOwnedDevice(caller, deviceId)
  if (!device) return { ok: false, reason: 'unknown_device' }
  const actsAsLocal = await actsAsLocalDevice(caller, deviceId)
  if (requireLocalIdentity && !actsAsLocal) return { ok: false, reason: 'not_local_device' }
  if (requireEnabled && !device.enabled) return { ok: false, reason: 'device_disabled' }
  return { ok: true, device, actsAsLocal }
}

/**
 * Whether `deviceWork` could find anything: one statement, one round trip,
 * with the credential check inside it (a revoked or expired credential
 * throws, as any fenced query does). The commands read asks this before the
 * full read, which stays fenced and is the only path that hands over message
 * text or queued runs. Mailbox notices are not modelled: with them on, a live
 * run always counts as possible work and the full read decides.
 * With `skipDeviceCommands` (a daemon that reads them from the snapshot), the same
 * statement also returns the oldest pending device command outside that list:
 * only its id and kind, which the report hands over too.
 */
export async function deviceMayHaveWork(deviceId: string, skip: readonly string[], options: { activeTurnSteer?: boolean; runControlCommands?: boolean; mailboxNotices?: boolean; goalTokenId?: string; inputTokenId?: string; queued?: boolean; threadWorktrees?: boolean; skipDeviceCommands?: readonly string[] } = {}): Promise<{ work: boolean; foreman: boolean; threadCheckout: boolean; deviceCommand: { id: string; kind: DeviceCommandKind } | null }> {
  const uuid = (id: string) => z.uuid().safeParse(id).success
  const { readUnderDeviceAuthority } = await import('@/lib/db')
  const [work, deviceCommand, foreman, threadCheckout] = await readUnderDeviceAuthority<[boolean, { id: string; kind: DeviceCommandKind } | null, boolean, boolean]>(`json_build_array(EXISTS (SELECT 1 FROM agent_runs r WHERE r."deviceId"=$1 AND NOT (r.id = ANY($3::uuid[]))
    AND (r.status = ANY($2::text[]) OR ${takenBackSql('r')})
    AND (r.status <> 'queued' OR r."deletedAt" IS NULL)
    AND (r."stopRequestedAt" IS NOT NULL OR ${takenBackSql('r')} OR ($4 AND r.status='queued' AND r."deletedAt" IS NULL)
      OR ($5 AND r.status IN ('preparing','running','waiting_input'))
      OR (r.status IN ('running','waiting_input') AND r.input_requests IS NOT NULL AND jsonb_path_exists(r.input_requests, '$.*.answer'))
      ${options.goalTokenId ? `OR (r."deviceTokenId"=$11 AND r.status='running' AND r."leaseExpiresAt">now() AND EXISTS (SELECT 1 FROM run_goal_progress p
        WHERE p.run_id=r.id AND p.pause_requested_at IS NOT NULL AND p.data->>'status' IN ('active','paused') AND p.data->>'sessionId'=r."sessionId"))` : ''}
      OR EXISTS (SELECT 1 FROM run_messages m WHERE m."runId"=r.id AND m."deliveredAt" IS NULL AND m.failure IS NULL
        AND ($8 OR NOT EXISTS (SELECT 1 FROM coordinator_events e WHERE e.id=m.id AND e."userId"=m."userId" AND e.payload#>>'{threadSubmission,delivery}'='steer'))
        AND ($9 OR NOT EXISTS (SELECT 1 FROM coordinator_events e WHERE e.id=m.id AND e."userId"=m."userId" AND e.payload#>>'{threadSubmission,control,kind}'='compact'))))),
    CASE WHEN $6 THEN (SELECT json_build_object('id', c.id, 'kind', c.kind) FROM device_management_commands c
      WHERE c."deviceId"=$1 AND c."completedAt" IS NULL AND NOT (c.id = ANY($7::uuid[])) ORDER BY c."createdAt" LIMIT 1) END,
    EXISTS (SELECT 1 FROM device_foremen f
      JOIN device_token_devices d ON d."tokenId"=f.token_id AND d."deviceId"=f.device_id AND d."userId"=f.owner_id
      JOIN factory_thread_turns t ON t.execution_device_id=f.device_id AND t.execution_token_id=f.token_id AND t.outcome IS NULL
      WHERE f.device_id=$1 AND f.token_id=$10),
    ${options.threadWorktrees ? `EXISTS (SELECT 1 FROM thread_checkout_attempts c WHERE c.device_id=$1 AND c.state='pending')` : 'false'})`,
  [deviceId, [...UNFINISHED_RUN_STATUSES], skip.filter(uuid), Boolean(options.queued), Boolean(options.mailboxNotices), Boolean(options.skipDeviceCommands),
    (options.skipDeviceCommands ?? []).filter(uuid), Boolean(options.activeTurnSteer), Boolean(options.runControlCommands),
    options.inputTokenId ?? null, ...(options.goalTokenId ? [options.goalTokenId] : [])])
  return { work, deviceCommand, foreman, threadCheckout }
}

/**
 * What a device has waiting, read with one query of its runs per snapshot:
 * - `commands`: a person's message to a running agent (repeats until acked)
 *   and a stop someone asked for (repeats until the run ends);
 * - `queuedRuns`: runs waiting for it to claim them (only with `queued`).
 * Runs in `skip` (already handed over) are left out.
 */
export async function deviceWork(deviceId: string, skip: readonly string[], options: { activeTurnSteer?: boolean; runControlCommands?: boolean; mailboxNotices?: boolean; goalTokenId?: string; inputTokenId?: string; queued?: boolean } = {}): Promise<{ commands: RunCommand[]; queuedRuns: string[] }> {
  const skipUuids = skip.filter(id => z.uuid().safeParse(id).success)
  const takenBackCondition = sql`(${agentRuns.leaseExpiresAt}<=now() AND ${agentRuns.leaseExpiresAt}>now()-interval '${sql.raw(TAKEN_BACK_WINDOW)}' AND (${agentRuns.status} IN ('preparing','running','paused','waiting_input','finishing') OR ${agentRuns.stopReason}='device_lost'))`
  const rows = await db
    .select({ id: agentRuns.id, status: agentRuns.status, stopRequestedAt: agentRuns.stopRequestedAt,
      inputs: sql<typeof agentRuns.$inferSelect.inputRequests>`CASE WHEN ${agentRuns.deviceTokenId}=${options.inputTokenId ?? null}
        AND ${agentRuns.leaseExpiresAt}>now() AND ${agentRuns.deletedAt} IS NULL AND ${agentRuns.status} IN ('running','waiting_input')
        THEN ${agentRuns.inputRequests} END`,
      takenBack: sql<boolean>`${takenBackCondition}` })
    .from(agentRuns)
    .where(and(
      eq(agentRuns.deviceId, deviceId),
      skipUuids.length ? notInArray(agentRuns.id, skipUuids) : undefined,
      or(inArray(agentRuns.status, [...UNFINISHED_RUN_STATUSES]), takenBackCondition),
      sql`(${agentRuns.status} <> 'queued' OR ${agentRuns.deletedAt} IS NULL)`,
    ))
    .orderBy(
      sql`CASE WHEN ${agentRuns.stopRequestedAt} IS NOT NULL OR ${takenBackCondition} THEN 0 WHEN ${agentRuns.status} IN ('preparing','running','paused','waiting_input','finishing') THEN 1 ELSE 2 END`,
      asc(agentRuns.createdAt),
    )
    .limit(DEVICE_WORK_RUN_LIMIT)
  const skipped = new Set(skip)
  // A run whose lease ended gets its stop here, whether the server took it back
  // or a stop (policy, revocation, a person) ended the lease at the same time.
  const takenBack = rows.filter(run => run.takenBack && !skipped.has(run.id)).map(run => ({ kind: 'stop' as const, runId: run.id }))
  const live = rows.filter(run => !run.takenBack && !skipped.has(run.id))
  // A device is offered only as many queued runs as its saved concurrency limit still allows.
  const queued = options.queued ? live.filter(run => run.status === 'queued').map(run => run.id) : []
  const queuedRuns = queued.length ? queued.slice(0, Math.min(100, await freeDeviceSlots(pool, deviceId))) : []
  if (live.length === 0) return { commands: takenBack.slice(0, 500), queuedRuns }
  const liveIds = live.map(run => run.id)
  const messages = await db
    .select({ id: runMessages.id, runId: runMessages.runId, text: runMessages.text, origin: runMessages.origin,
      fileContext: runMessages.fileContext,
      review: sql<ReviewSource & { input: unknown } | null>`review.feedback`,
      steer: sql<boolean>`EXISTS (SELECT 1 FROM coordinator_events e WHERE e.id=${runMessages.id} AND e."userId"=${runMessages.userId} AND e.payload#>>'{threadSubmission,delivery}'='steer')`,
      control: sql<Record<string, unknown> | null>`(SELECT e.payload->'threadSubmission'->'control' FROM coordinator_events e WHERE e.id=${runMessages.id} AND e."userId"=${runMessages.userId} LIMIT 1)` })
    .from(runMessages)
    // Start with the live runs' indexed bindings and boards. Only the accepted
    // delivery receipt identifies a review, never the display text.
    .leftJoin(sql`(SELECT r.id AS "runId", r."userId", b.receipt#>>'{delivery,id}' AS "messageId",
        jsonb_build_object('input',b.input,'snapshotId',b."snapshotId",'repositoryKey',board."repositoryKey",
          'revision',s.snapshot->'revision') AS feedback
      FROM coding_workspace_bindings binding JOIN ${agentRuns} r ON r.id=binding."runId" AND r."userId"=binding."ownerId"
      JOIN coding_workspace_review_boards board ON board."workspaceId"=binding."workspaceId"
        AND board."taskId"=r."issueId" AND board."repositoryKey"=binding."repositoryKey"
      JOIN coding_workspace_review_batches b ON b."boardId"=board.id AND b."userId"=r."userId"
        AND b.destination='agent' AND b.state='accepted' AND b.receipt#>>'{delivery,kind}'='run_message'
        AND b.receipt#>>'{delivery,runId}'=r.id::text AND b.input->>'runId'=r.id::text AND b.input->>'repoId'=binding."repoId"::text
      LEFT JOIN coding_workspace_snapshots s ON s.id=b."snapshotId" AND s."boardId"=board.id
      WHERE binding."runId"=ANY(${sql.param(liveIds)}::uuid[])) review`,
    sql`review."runId"=${runMessages.runId} AND review."userId"=${runMessages.userId} AND review."messageId"=${runMessages.id}::text`)
    .where(and(isNull(runMessages.deliveredAt), sql`failure IS NULL`, inArray(runMessages.runId, liveIds)))
    .orderBy(asc(runMessages.createdAt))
    .limit(500)
  // The runId filter above excludes mailbox messages, whose runId is null.
  const schema = messages.some(row => row.review) ? (await import('./coding-workspace/diff/batch-store')).storedReviewBatch : undefined
  const pending = messages.map(row => {
    const review = row.review && schema ? reviewFeedback(schema.parse(row.review.input), row.review) : undefined
    return { ...row, review, text: review?.message.text ?? row.text }
  })
  const references = await deliveredReferences(pending.filter(row => !row.review || row.review.message.kind === 'message'))
  const inputs: RunCommand[] = pending.flatMap(({ id, runId, text, origin, steer, control, review, fileContext }): RunCommand[] => {
    if (!runId) return []
    if (review) {
      const source = review.message.kind === 'message' ? runMessageContext({ id, runId, origin, text }, references.get(id)) : []
      return [{ kind: 'input', runId, messageId: id, text, inputContext: [...review.inputContext, ...source] }]
    }
    const controlKind = typeof control?.kind === 'string' ? control.kind : null
    if (controlKind === 'compact') {
      if (!options.runControlCommands) return []
      const instructions = typeof control?.instructions === 'string' && control.instructions.trim() ? control.instructions.trim() : undefined
      return [{ kind: 'compact' as const, runId, messageId: id, ...(instructions ? { instructions } : {}) }]
    }
    if (options.runControlCommands && controlKind === 'client_composed')
      return [{ kind: 'input', runId, messageId: id, text, clientComposed: true }]
    if (options.runControlCommands && controlKind === 'slash' && typeof control?.name === 'string' && control.name.trim()) {
      const args = typeof control.args === 'string' && control.args.trim() ? control.args.trim() : undefined
      return [{ kind: 'input', runId, messageId: id, text, slashCommand: { name: control.name.trim(), ...(args ? { args } : {}) } }]
    }
    if (steer && !options.activeTurnSteer) return []
    const inputContext = runMessageContext({ id, runId, origin, text }, references.get(id))
    if (fileContext) inputContext.push(...fileContext)
    return [{ kind: steer ? 'steer' : 'input', runId, messageId: id, text, inputContext }]
  })
  const answers = live.flatMap(run => run.stopRequestedAt ? [] : Object.values(run.inputs ?? {}).flatMap(
    ({ answer }): RunCommand[] => answer ? [{ kind: 'answer', runId: run.id, answer }] : [],
  ))
  const stops: RunCommand[] = live.filter(run => run.stopRequestedAt).map(run => ({ kind: 'stop', runId: run.id }))
  const notices = options.mailboxNotices ? await pendingMailboxNotices(deviceId, live.filter(run => !run.stopRequestedAt).map(run => run.id)) : []
  const goalPauses = options.goalTokenId ? (await db.execute<{ runId: string; goalId: string }>(sql`SELECT r.id AS "runId",p.data->>'goalId' AS "goalId"
    FROM ${runGoalProgress} p JOIN ${agentRuns} r ON r.id=p.run_id
    WHERE r.id=ANY(${sql.param(live.map(run => run.id))}::uuid[]) AND r."deviceId"=${deviceId} AND r."deviceTokenId"=${options.goalTokenId}
      AND r."deletedAt" IS NULL AND r."stopRequestedAt" IS NULL AND r.status='running' AND r."leaseExpiresAt">now()
      AND p.pause_requested_at IS NOT NULL AND p.data->>'status' IN ('active','paused') AND p.data->>'sessionId'=r."sessionId"`)).rows : []
  return { commands: [...stops, ...takenBack, ...answers, ...goalPauses.map(pending => ({ kind: 'pause_goal' as const, ...pending })), ...notices, ...inputs].slice(0, 500), queuedRuns }
}

/**
 * The owner's typed references in each message, resolved as the owner may read them in the run's workspace (#2941),
 * for the delivery metadata only. A peer's message is delivered as it is.
 */
async function deliveredReferences(messages: { id: string; runId: string | null; text: string; origin: string }[]) {
  const { messageReferences } = await import('./composer-references')
  const owned = messages.filter(message => message.runId && message.origin === 'owner' &&
    messageReferences(message.text).length)
  const resolved = new Map<string, Awaited<ReturnType<typeof import('./message-references').resolveMessageReferences>>>()
  if (!owned.length) return resolved
  const ownedById = new Map(owned.map(message => [message.id, message]))
  const rows = await db
    .select({ id: runMessages.id, userId: agentRuns.userId, workspaceId: agentRuns.workspaceId })
    .from(runMessages)
    .innerJoin(agentRuns, and(eq(agentRuns.id, runMessages.runId), eq(agentRuns.userId, runMessages.userId)))
    .where(inArray(runMessages.id, owned.map(message => message.id)))
  const groups = new Map<string, { reader: { userId: string; workspaceId: string }; items: { id: string; text: string }[] }>()
  for (const row of rows) {
    const message = ownedById.get(row.id)
    if (!message || !row.workspaceId) continue
    const key = `${row.userId}:${row.workspaceId}`
    let group = groups.get(key)
    if (!group) {
      group = { reader: { userId: row.userId, workspaceId: row.workspaceId }, items: [] }
      groups.set(key, group)
    }
    group.items.push({ id: row.id, text: message.text })
  }
  const { resolveMessageReferencesBatch } = await import('./message-references')
  for (const group of groups.values()) {
    // A reader that lost the workspace sees nothing: the markers go out as unavailable, and the device's work still goes out.
    const batch = await resolveMessageReferencesBatch(group.reader, group.items.map(item => item.text))
      .catch(() => group.items.map(item => messageReferences(item.text).map(ref => ({ ...ref, unavailable: true as const }))))
    group.items.forEach((item, index) => {
      resolved.set(item.id, batch[index] ?? [])
    })
  }
  return resolved
}

/** Marks messages the agent now holds; called by the daemon's ack. */
export async function ackCommands(deviceId: string, delivered: readonly string[], refusedSteers: readonly string[] = []): Promise<void> {
  if (refusedSteers.length) {
    const refused = await db.execute<{ runId: string }>(sql`UPDATE ${runMessages} m SET failure='threadDeliveryUnavailable'
      FROM ${agentRuns} r,coordinator_events e WHERE m.id=ANY(${sql.param([...refusedSteers])}::uuid[]) AND m."runId"=r.id AND r."deviceId"=${deviceId}
        AND r."userId"=m."userId" AND e.id=m.id AND e."userId"=m."userId" AND e.payload#>>'{threadSubmission,delivery}'='steer'
        AND m."deliveredAt" IS NULL AND m.failure IS NULL RETURNING m."runId"`)
    const { runChanged } = await import('./live/panels')
    for (const runId of new Set(refused.rows.map(row => row.runId))) await runChanged(pool, runId)
  }
  if (delivered.length === 0) return
  await ackMailboxNotices(deviceId, delivered)
  const owned = await db
    .select({ id: runMessages.id, runId: runMessages.runId, steer: sql<boolean>`EXISTS (SELECT 1 FROM coordinator_events e WHERE e.id=${runMessages.id}
      AND e."userId"=${runMessages.userId} AND e.payload#>>'{threadSubmission,delivery}'='steer')` })
    .from(runMessages)
    .innerJoin(agentRuns, eq(agentRuns.id, runMessages.runId))
    .where(and(eq(agentRuns.deviceId, deviceId), inArray(runMessages.id, [...delivered])))
  if (owned.length === 0) return
  const acknowledged = await db
    .update(runMessages)
    .set({ deliveredAt: new Date() })
    .where(and(inArray(runMessages.id, owned.map(row => row.id)), isNull(runMessages.deliveredAt),sql`failure IS NULL`)).returning({ id: runMessages.id })
  const changed = new Set(acknowledged.map(row => row.id))
  const steered = owned.flatMap(row => row.steer && row.runId && changed.has(row.id) ? [row.runId] : [])
  if (steered.length) {
    const { runChanged } = await import('./live/panels')
    for (const runId of new Set(steered)) await runChanged(pool, runId)
  }
}

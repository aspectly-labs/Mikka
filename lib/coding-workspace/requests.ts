import 'server-only'
import { withPoolTransaction } from '../db/pool-transaction'
import { withDatabaseClient } from '../db'
import { runChanged } from '../live/panels'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Pool } from 'pg'
import {
  CodingWorkspaceError, WORKSPACE_REQUEST_TTL_MS, workspaceReadCommand, workspaceReadResult, workspaceRequestPathsAllowed,
  type WorkspaceReadCommand, type WorkspaceReadRequest, type WorkspaceReadResult, type WorkspaceReadReceipt, type RunWorktreeIdentity,
} from '@mikka/protocol/coding-workspace'
import { DEVICE_WORK_CHANNEL, notifyChannel, subscribeShared } from '../db/listen'
import { wakeDeviceWorkNow } from '../device-gateway-notify'
import { secretMaskerFor } from '../secrets/runtime'
import { maskDeep, type Masker } from '../secrets/mask'
import { resolveRunWorktree, type WorkspaceActor, type WorkspaceQuery } from './identity'
import { validateWorkspaceReceipt } from './receipt'
import { retainGitUndo } from './git/undo'
import { finishOperation, finishUndo, isWorkspaceMutation, workspaceMutationKinds, workspaceReceiptGrace, type WorkspaceMutation } from './git/ops'
import { withWorkspaceAuthority, type WorkspaceAuthorizedActor } from './authority'
import { withReviewTransaction, type ReviewScope } from './diff/authority'
import { WORKSPACE_GIT_UNDO_TTL_MS } from '@mikka/protocol/coding-workspace-git'

const receiptPolicy = Symbol('workspace-receipt-mask-policy')
const receiptIdentity = Symbol('workspace-receipt-identity')
/** Private evidence only; it never appears in a device or public DTO. */
export function workspaceResultMaskPolicy(result: object): string | undefined {
  return (result as { [receiptPolicy]?: string })[receiptPolicy]
}

export function workspaceResultIdentity(result: object): RunWorktreeIdentity | undefined {
  return (result as { [receiptIdentity]?: RunWorktreeIdentity })[receiptIdentity]
}

export function copyWorkspaceResultMaskPolicy<T extends object>(source: object, target: T): T {
  Object.defineProperty(target, receiptPolicy, { value: workspaceResultMaskPolicy(source) })
  Object.defineProperty(target, receiptIdentity, { value: workspaceResultIdentity(source) })
  return target
}

/** Call after asynchronous authorization and immediately before exposing or
 * committing source fragments. Partial text cannot prove safety against a
 * newly registered secret that spans multiple selected ranges. */
export async function assertWorkspaceResultMaskPolicy(result: object, actor: WorkspaceActor): Promise<void> {
  const policy = workspaceResultMaskPolicy(result)
  const mask = await secretMaskerFor({ workspaceId: actor.workspaceId, ownerId: actor.userId })
  if (!policy || policy !== mask.sourcePolicy) throw new CodingWorkspaceError('workspace_path_unavailable')
}

type Checkout = Awaited<ReturnType<typeof resolveRunWorktree>>
type Published = { binding: Checkout; request: WorkspaceReadRequest; expiresAt: Date }
type Admission = { request: WorkspaceMutation } | { result: WorkspaceReadResult }

function maskerFor(actor: WorkspaceActor) {
  return secretMaskerFor({ workspaceId: actor.workspaceId, ownerId: actor.userId })
}

async function publishRequest(client: WorkspaceQuery, id: string, actor: WorkspaceActor, binding: Checkout,
  request: WorkspaceReadRequest, mask: Masker, expiresAt: Date, signal?: AbortSignal): Promise<Published> {
  if (!workspaceRequestPathsAllowed(request) || !isDeepStrictEqual(maskDeep(request, mask), request))
    throw new CodingWorkspaceError('workspace_path_unavailable')
  // The shared quota is serialized per owner; this lock never spans device I/O.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`coding-workspace:${actor.userId}`])
  const active = await client.query(`SELECT count(*)::int AS n FROM coding_workspace_requests WHERE "ownerId"=$1
    AND "expiresAt">clock_timestamp() AND result IS NULL`, [actor.userId])
  if (active.rows[0].n >= 8) throw new CodingWorkspaceError('workspace_limit_exceeded')
  if (signal?.aborted) throw new CodingWorkspaceError('workspace_machine_unavailable')
  const { identity, tokenId, deviceRepoId } = binding
  await client.query(`INSERT INTO coding_workspace_requests (id,"ownerId","workspaceId","runId","repoId","deviceId","tokenId",identity,request,"expiresAt")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [id, actor.userId, actor.workspaceId, identity.runId, deviceRepoId, identity.deviceId, tokenId, identity, request, expiresAt])
  await notifyChannel(client, DEVICE_WORK_CHANNEL, [identity.deviceId])
  return { binding, request, expiresAt }
}

async function exchangeWorkspaceRequest(database: Pool, membership: WorkspaceQuery, actor: WorkspaceActor, signal: AbortSignal | undefined,
  publish: (id: string, listening: boolean) => Promise<Published | { result: WorkspaceReadResult }>,
  authorize?: (live: RunWorktreeIdentity) => Promise<void>): Promise<WorkspaceReadResult> {
  const id = randomUUID()
  const subscription = await subscribeShared(database, DEVICE_WORK_CHANNEL, [`workspace:${id}`], signal)
  let published: Published | undefined
  try {
    const admission = await publish(id, Boolean(subscription))
    if ('result' in admission) return admission.result
    published = admission
    const { binding, request, expiresAt } = admission
    const { runId, repoId, deviceId } = binding.identity
    const fileWrite = request.kind === 'file_save' || request.kind === 'file_rename' || request.kind === 'file_delete'
    await wakeDeviceWorkNow(deviceId)
    if (!subscription) throw new CodingWorkspaceError('workspace_machine_unavailable')
    for (;;) {
      subscription.reset()
      const { rows: [row] } = await database.query<{ result: unknown; maskPolicy: string | null }>('SELECT result,"maskPolicy" FROM coding_workspace_requests WHERE id=$1 AND "ownerId"=$2 AND "expiresAt">clock_timestamp()', [id, actor.userId])
      if (row?.result) {
        const fresh = await resolveRunWorktree(database, membership, actor, runId, repoId)
        if (fresh.identity.bindingId !== binding.identity.bindingId) throw new CodingWorkspaceError('workspace_version_conflict')
        const { undoAvailable, ...plain } = row.result as Record<string, unknown>
        const result = workspaceReadResult.parse(fileWrite ? plain : row.result)
        if (result.ok) {
          Object.defineProperty(result, receiptPolicy, { value: row.maskPolicy ?? undefined })
          if ('identity' in result) Object.defineProperty(result, receiptIdentity, { value: result.identity })
          await assertWorkspaceResultMaskPolicy(result, actor)
          await authorize?.(binding.identity)
          if (fileWrite) Object.defineProperty(result, 'undoAvailable', { value: undoAvailable, enumerable: true })
        }
        return result
      }
      if (!row || signal?.aborted || subscription.lost || Date.now() >= expiresAt.getTime()) throw new CodingWorkspaceError('workspace_machine_unavailable')
      if (await subscription.next(expiresAt.getTime() - Date.now(), signal) !== 'notified') throw new CodingWorkspaceError('workspace_machine_unavailable')
    }
  } finally {
    subscription?.close()
    // A read belongs to the caller; a published write belongs to its device receipt.
    if (published) await database.query(`DELETE FROM coding_workspace_requests WHERE id=$1 AND "ownerId"=$2
      AND (NOT $3::boolean OR result IS NOT NULL)`, [id, actor.userId, isWorkspaceMutation(published.request)])
  }
}

export async function requestWorkspaceRead(database: Pool, membership: WorkspaceQuery, actor: WorkspaceActor,
  runId: string, repoId: string, request: WorkspaceReadRequest, signal?: AbortSignal, options: { ttlMs?: number; repositoryKey?: string } = {}) {
  if (isWorkspaceMutation(request)) throw new CodingWorkspaceError('workspace_path_unavailable')
  return exchangeWorkspaceRequest(database, membership, actor, signal, async (id, listening) => {
    if (!listening) throw new CodingWorkspaceError('workspace_machine_unavailable')
    const binding = await resolveRunWorktree(database, membership, actor, runId, repoId, options.repositoryKey)
    const mask = await maskerFor(actor)
    const ttl = Math.min(Math.max(options.ttlMs ?? WORKSPACE_REQUEST_TTL_MS, 1_000), 60_000)
    return withPoolTransaction(database, client => publishRequest(client, id, actor, binding, request, mask, new Date(Date.now() + ttl), signal))
  })
}

/** The operation claim and original dispatch commit together. A missing commit
 * acknowledgement can never release the previously published operation. */
export function requestWorkspaceMutation(database: Pool, membership: Pool, actor: WorkspaceAuthorizedActor,
  runId: string, repoId: string, signal: AbortSignal | undefined,
  admit: (client: WorkspaceQuery, scope: ReviewScope, mask: () => Promise<Masker>) => Promise<Admission>) {
  return exchangeWorkspaceRequest(database, membership, actor, signal,
    (id, listening) => withReviewTransaction(database, membership, actor, runId, repoId, async (client, scope, lease) => {
      let masked: Promise<Masker> | undefined
      // Secret reads borrow this already-authorized client, not another slot
      // in the same bounded APP pool.
      const mask = () => masked ??= withDatabaseClient(client, () => maskerFor(actor))
      const decision = await admit(client, scope, mask)
      if ('result' in decision) return decision
      if (!listening) throw new CodingWorkspaceError('workspace_machine_unavailable')
      const binding = await lease.bindLive(repoId)
      return publishRequest(client, id, actor, binding, decision.request, await mask(), new Date(Date.now() + 60_000), lease.signal)
    }, { historical: true, signal }),
    live => withWorkspaceAuthority(database, membership, actor, runId, async () => {}, { live, signal }))
}

/** Called only inside withDeviceRoute, so its queries retain the credential fence. */
export async function pendingWorkspaceReads(database: WorkspaceQuery, membership: WorkspaceQuery,
  caller: { userId: string; tokenId: string }, deviceId: string, skip: readonly string[] = [],
  capabilities: { diff?: boolean; git?: boolean; multiRepo?: boolean } = {}): Promise<WorkspaceReadCommand[]> {
  const { rows } = await database.query<{ id: string; identity: WorkspaceReadCommand['identity']; request: WorkspaceReadRequest; expiresAt: Date }>(
    `SELECT id,identity,request,"expiresAt" FROM coding_workspace_requests WHERE "deviceId"=$1 AND "ownerId"=$2 AND "tokenId"=$3
      AND result IS NULL AND "expiresAt">clock_timestamp() AND NOT(id=ANY($4::uuid[]))
      AND ($5::boolean OR request->>'kind' NOT IN ('diff_snapshot','diff_file'))
      AND ($6::boolean OR request->>'kind' NOT IN ('git_status','git_history','git_revert_preview','git_revert_apply',
        'git_undo','git_checkpoint_preview','git_checkpoint_restore','file_save','file_rename','file_delete'))
      AND ($7::boolean OR identity->>'repoId'="repoId"::text)
      ORDER BY "createdAt" LIMIT 4`, [deviceId, caller.userId, caller.tokenId, skip, capabilities.diff === true, capabilities.git === true, capabilities.multiRepo === true])
  const result: WorkspaceReadCommand[] = []
  for (const row of rows) {
    try {
      const current = await resolveRunWorktree(database, membership, { userId: caller.userId, workspaceId: row.identity.workspaceId }, row.identity.runId, row.identity.repoId)
      if (current.identity.bindingId === row.identity.bindingId) result.push(workspaceReadCommand.parse({ ...row, expiresAt: row.expiresAt.toISOString() }))
    } catch (error) { if (!(error instanceof CodingWorkspaceError)) throw error }
  }
  return result
}

export async function finishWorkspaceRead(database: Pool, membership: Pool,
  caller: { userId: string; tokenId: string }, deviceId: string, id: string, receipt: WorkspaceReadReceipt): Promise<boolean> {
  const { rows: [row] } = await database.query<{ identity: WorkspaceReadCommand['identity']; request: WorkspaceReadRequest }>(
    `SELECT identity,request FROM coding_workspace_requests WHERE id=$1 AND "ownerId"=$2 AND "deviceId"=$3 AND "tokenId"=$4 AND result IS NULL
      AND ("expiresAt">clock_timestamp() OR (request->>'kind'=ANY($5::text[]) AND "expiresAt"+${workspaceReceiptGrace}>clock_timestamp()))`,
    [id, caller.userId, deviceId, caller.tokenId, workspaceMutationKinds])
  if (!row) return false
  const actor = { userId: caller.userId, workspaceId: row.identity.workspaceId }
  const current = await resolveRunWorktree(database, membership, actor, row.identity.runId, row.identity.repoId)
  if (current.identity.bindingId !== row.identity.bindingId) return false
  const mask = await secretMaskerFor({ workspaceId: actor.workspaceId, ownerId: actor.userId })
  const response = validateWorkspaceReceipt(row.request, row.identity, receipt, mask)
  if (!response) return false
  const mutation = isWorkspaceMutation(row.request) ? row.request : null
  const store = async (connection: WorkspaceQuery) => {
    const saved = await connection.query(`UPDATE coding_workspace_requests SET result=$5,"maskPolicy"=$6 WHERE id=$1 AND "ownerId"=$2
      AND "deviceId"=$3 AND "tokenId"=$4 AND result IS NULL
      AND "expiresAt"+CASE WHEN $7::boolean THEN ${workspaceReceiptGrace} ELSE interval '0' END>clock_timestamp() RETURNING id`,
    [id, caller.userId, deviceId, caller.tokenId, response, mask.sourcePolicy ?? null, Boolean(mutation)])
    if (!saved.rowCount) return false
    // A device failure need not mean nothing was written. Keep that receipt
    // under the original ID instead of giving a retry permission to write.
    if (mutation && !response.ok) {
      const scope = [actor.userId, row.identity.workspaceId, row.identity.runId, row.identity.repoId]
      if (mutation.kind === 'git_undo') await connection.query(`UPDATE coding_workspace_git_operations SET "undoReceipt"=$2,
        "undoClaimedAt"=NULL,"undoFiles"=NULL,"undoMaskPolicy"=NULL,"undoAvailable"=false,"undoReason"='none',"updatedAt"=now()
        WHERE "operationId"=$1 AND "ownerId"=$3 AND "workspaceId"=$4 AND "runId"=$5 AND "repoId"=$6
          AND state='applied' AND "undoClaimedAt" IS NOT NULL`,
      [mutation.undoOf, { ...response, operationId: mutation.operationId }, ...scope])
      else await connection.query(`UPDATE coding_workspace_git_operations SET state='failed',receipt=$2,payload=NULL,"updatedAt"=now()
        WHERE "operationId"=$1 AND "ownerId"=$3 AND "workspaceId"=$4 AND "runId"=$5 AND "repoId"=$6 AND state='delivering'`,
      [mutation.operationId, response, ...scope])
    }
    if (mutation && response.ok) {
      if (mutation.kind === 'git_undo') await finishUndo(connection, actor.userId, mutation.undoOf, response)
      else {
        await retainGitUndo(connection, mutation, receipt, mask, actor.userId)
        const applied = await finishOperation(connection, actor.userId, mutation.operationId, response,
          new Date(Date.now() + WORKSPACE_GIT_UNDO_TTL_MS))
        await connection.query('UPDATE coding_workspace_requests SET result=$2 WHERE id=$1',
          [id, { ...response, undoAvailable: applied.undoAvailable }])
      }
      await runChanged(connection, row.identity.runId)
    }
    await notifyChannel(connection, DEVICE_WORK_CHANNEL, [`workspace:${id}`])
    return true
  }
  const saved = mutation
    ? await withWorkspaceAuthority(database, membership, { ...actor, credential: { kind: 'device', id: caller.tokenId, deviceId } },
      row.identity.runId, store, { live: row.identity })
    : await store(database)
  if (saved) {
    // A push can coalesce a burst larger than one four-command page. Receipt
    // completion is the next work event, so drain any remainder without an
    // idle timer or waiting for an unrelated heartbeat.
    const pending = await database.query(`SELECT 1 FROM coding_workspace_requests WHERE "deviceId"=$1 AND "ownerId"=$2
      AND "tokenId"=$3 AND result IS NULL AND "expiresAt">clock_timestamp() LIMIT 1`, [deviceId, caller.userId, caller.tokenId])
    if (pending.rowCount) {
      await notifyChannel(database, DEVICE_WORK_CHANNEL, [deviceId])
      await wakeDeviceWorkNow(deviceId)
    }
  }
  return saved
}

import 'server-only'
import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { Masker } from '../secrets/mask'
import { withPoolTransaction } from '../db/pool-transaction'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns, issues } from '@/lib/db/schema'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { artifactStorage, deleteArtifactObject, getArtifactObjectStream, putArtifactObjectStream } from '@/lib/artifacts/storage'
import { projectRepositoryKey } from '@/lib/project-resources/contracts'
import { TASK_WORKSPACE_PREFIX, TASK_WORKSPACE_SUFFIX } from '@mikka/protocol/task-workspace-storage'

const contentType = 'application/zstd'
const uuid = z.uuid().refine(value => value === value.toLowerCase())
const scopeSchema = z.object({ ownerId: z.string().min(1), workspaceId: uuid, issueId: uuid, repositoryKey: z.string() })
  .refine(value => projectRepositoryKey.safeParse(value.repositoryKey).data === value.repositoryKey)
const manifestSchema = z.object({ id: uuid, size: z.number().int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  headSha: z.string().regex(/^[a-f0-9]{40}$/) })
const fenceSchema = z.object({ runId: uuid, epoch: z.number().int().positive().max(2147483647), operationId: uuid, sandboxId: z.string().min(1) })

export type TaskWorkspaceArchiveScope = z.infer<typeof scopeSchema>
type TaskWorkspaceArchiveManifest = z.infer<typeof manifestSchema>
type TaskWorkspaceArchiveFence = z.infer<typeof fenceSchema>

export const portableTaskArchiveEnabled = () => artifactStorage('task-workspaces') === 'r2'

function parseArchiveScope(scope: TaskWorkspaceArchiveScope) {
  const { ownerId, workspaceId, issueId, repositoryKey } = scopeSchema.parse(scope)
  const parts = [ownerId, workspaceId, issueId, repositoryKey] as const
  const hash = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  return { ownerId, workspaceId, issueId, repositoryKey, parts, hash }
}

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function taskWorkspaceArchiveKey(scope: TaskWorkspaceArchiveScope, archiveId: string): string {
  return objectKey(parseArchiveScope(scope).hash, uuid.parse(archiveId))
}

function objectKey(scope: string, id: string) {
  return `${TASK_WORKSPACE_PREFIX}${scope}/${id}${TASK_WORKSPACE_SUFFIX}`
}

const preparedArchive = Symbol('preparedTaskWorkspaceArchive')
type PreparedTaskWorkspaceArchive = Readonly<{ [preparedArchive]: string; manifest: Readonly<TaskWorkspaceArchiveManifest> }>

type ByteReceipt = Pick<TaskWorkspaceArchiveManifest, 'size' | 'sha256'>

function verifiedArchive(source: ReadableStream<Uint8Array>, manifest: ByteReceipt, signal?: AbortSignal) {
  const hash = createHash('sha256')
  let offset = 0
  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array<ArrayBuffer>>({
    transform(value, controller) {
      if (value.byteLength > manifest.size - offset) throw new Error('Task workspace archive size mismatch')
      const bytes = Uint8Array.from(value)
      hash.update(bytes)
      offset += bytes.byteLength
      controller.enqueue(bytes)
    },
    flush() {
      if (offset !== manifest.size || hash.digest('hex') !== manifest.sha256) throw new Error('Task workspace archive integrity mismatch')
    },
  }), { signal })
}

/** Providers seal and dispose their file. Only reopen it for upload after a full, clean pass. */
export async function openVerifiedWorkspaceArchive<T extends ReadableStream<Uint8Array>>(
  readSealed: () => Promise<T>, receipt: ByteReceipt, mask: Masker,
) {
  const { verifyTaskArchive } = await import('@mikka/protocol/node-task-workspace-archive')
  const check = new AbortController()
  try {
    await verifyTaskArchive(verifiedArchive(await readSealed(), receipt, check.signal), mask)
  } finally {
    // A rejected member may leave a remote read waiting for more bytes.
    check.abort()
  }
  return readSealed()
}

async function verifyStoredArchive(key: string, manifest: TaskWorkspaceArchiveManifest, signal: AbortSignal) {
  const reader = verifiedArchive(await getArtifactObjectStream(key, signal, 'task-workspaces'), manifest).getReader()
  try {
    while (!(await reader.read()).done) { /* Drain through the digest verifier. */ }
  } finally {
    reader.releaseLock()
  }
}

/** Reserve and verify the immutable object before borrowing a park transaction. */
export async function prepareTaskWorkspaceArchive(
  pool: Pool, scope: TaskWorkspaceArchiveScope, rawManifest: TaskWorkspaceArchiveManifest,
  input: Uint8Array | ReadableStream<Uint8Array>, signal: AbortSignal = new AbortController().signal,
): Promise<PreparedTaskWorkspaceArchive> {
  // Keep network activity inside the independently committed reservation lease.
  signal = AbortSignal.any([signal, AbortSignal.timeout(12 * 60 * 60 * 1000)])
  const { hash } = parseArchiveScope(scope)
  const manifest = Object.freeze(manifestSchema.parse(rawManifest))
  if (input instanceof Uint8Array) {
    if (input.byteLength !== manifest.size) throw new Error('Task workspace archive size mismatch')
    if (digest(input) !== manifest.sha256) throw new Error('Task workspace archive integrity mismatch')
  }
  signal.throwIfAborted()
  const { rowCount } = await pool.query(`INSERT INTO task_workspace_archive_objects AS object ("scopeHash", id, size, sha256, "headSha")
    VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT ("scopeHash", id) DO UPDATE SET "expiresAt"=CASE
      WHEN object."headThreadId" IS NULL THEN now()+interval '1 day' ELSE object."expiresAt" END
    WHERE object.size=excluded.size AND object.sha256=excluded.sha256
      AND object."headSha"=excluded."headSha" AND object."deletedAt" IS NULL`,
  [hash, manifest.id, manifest.size, manifest.sha256, manifest.headSha])
  if (!rowCount) throw new Error('Task workspace archive reservation conflicts with an existing or retired ID')
  signal.throwIfAborted()
  const key = objectKey(hash, manifest.id)
  const stream = input instanceof Uint8Array ? new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(input); controller.close() },
  }) : input
  await putArtifactObjectStream(key, verifiedArchive(stream, manifest), contentType, manifest.size, manifest.sha256, signal, 'task-workspaces')
  // An existing immutable key is accepted only after verifying its exact bytes.
  await verifyStoredArchive(key, manifest, signal)
  signal.throwIfAborted()
  return Object.freeze({ [preparedArchive]: hash, manifest })
}

/** The caller owns the transaction and the park locks on this exact run and machine. */
export async function publishTaskWorkspaceArchive(
  client: PoolClient, scope: TaskWorkspaceArchiveScope, rawFence: TaskWorkspaceArchiveFence, prepared: PreparedTaskWorkspaceArchive,
): Promise<boolean> {
  const { ownerId, workspaceId, issueId, repositoryKey, parts, hash } = parseArchiveScope(scope)
  if (prepared[preparedArchive] !== hash) return false
  const fence = fenceSchema.parse(rawFence)
  const { manifest } = prepared
  const { rows: [machine] } = await drizzle(client).execute<{
    runCreatedAt: string; remoteUrl: string | null; threadId: string | null
  }>(sql`
    SELECT run."createdAt"::text AS "runCreatedAt", repo."remoteUrl", run.thread_id AS "threadId"
    FROM thread_machines machine
    JOIN ${agentRuns} run ON run.id=machine."runId" AND run."userId"=machine."ownerId" AND run."issueId"=machine."issueId"
    JOIN device_repos repo ON repo.id=machine."repoId" AND repo."deviceId"=machine."deviceId" AND repo."userId"=machine."ownerId"
    JOIN ${issues} task ON task.id=machine."issueId" AND task."workspaceId"=machine."workspaceId" AND task."ownershipState"='bound'
    LEFT JOIN threads t ON t.id=run.thread_id AND t.owner_id=machine."ownerId" AND t.workspace_id=machine."workspaceId" AND t.issue_id=machine."issueId"
    WHERE machine."ownerId"=${ownerId} AND machine."workspaceId"=${workspaceId} AND machine."issueId"=${issueId} AND repo."repoPath"=${repositoryKey}
      AND machine."runId"=${fence.runId} AND machine.epoch=${fence.epoch} AND machine."operationId"=${fence.operationId} AND machine."sandboxId"=${fence.sandboxId}
      AND machine.state NOT IN ('ended', 'error') AND (run.thread_id IS NULL OR t.id IS NOT NULL)
    FOR UPDATE OF machine`)
  if (!machine?.remoteUrl || !repositoryBindingMatches(repositoryKey, machine.remoteUrl)) return false

  // Only publishes of the same latest pointer serialize. The live Task-only
  // writer keeps its original lock and continues to see exactly its old row.
  const lock = `task-workspace-archive:${hash}${machine.threadId ? ':' + machine.threadId : ''}`
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lock])
  if (machine.threadId) return publishThreadArchive(client, hash, {
    threadId: machine.threadId, issueId, createdAt: machine.runCreatedAt, fence, manifest,
  })
  const order = [...parts, machine.runCreatedAt, fence.runId, fence.epoch, fence.operationId]
  const { rows: [current] } = await client.query<{ id: string; newer: boolean; sameFence: boolean; size: string; sha256: string; headSha: string }>(`
    SELECT "archiveId" AS id, size, sha256, "headSha",
      ("sourceRunCreatedAt", "sourceRunId", "sourceEpoch") >= ($5::timestamptz, $6::uuid, $7::int) AS newer,
      ("sourceRunId", "sourceEpoch", "sourceOperationId") = ($6::uuid, $7::int, $8::uuid) AS "sameFence"
    FROM task_workspace_archives
    WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "issueId"=$3 AND "repositoryKey"=$4`, order)
  if (current?.sameFence) return Number(current.size) === manifest.size && current.sha256 === manifest.sha256 && current.headSha === manifest.headSha
  if (current?.newer) return false

  const { rowCount: reserved } = await client.query(`SELECT id FROM task_workspace_archive_objects
    WHERE "scopeHash"=$1 AND id=$2 AND size=$3 AND sha256=$4 AND "headSha"=$5 AND "deletedAt" IS NULL
      AND "headThreadId" IS NULL FOR UPDATE`,
  [hash, manifest.id, manifest.size, manifest.sha256, manifest.headSha])
  if (!reserved) return false
  const { rowCount } = await client.query(`
    INSERT INTO task_workspace_archives ("ownerId", "workspaceId", "issueId", "repositoryKey",
      "sourceRunCreatedAt", "sourceRunId", "sourceEpoch", "sourceOperationId", "archiveId", size, sha256, "scopeHash", "headSha")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
    ON CONFLICT ("ownerId", "workspaceId", "issueId", "repositoryKey") DO UPDATE SET
      "sourceRunCreatedAt"=excluded."sourceRunCreatedAt", "sourceRunId"=excluded."sourceRunId",
      "sourceEpoch"=excluded."sourceEpoch", "sourceOperationId"=excluded."sourceOperationId",
      "archiveId"=excluded."archiveId", size=excluded.size, sha256=excluded.sha256, "headSha"=excluded."headSha"
    WHERE (task_workspace_archives."sourceRunCreatedAt", task_workspace_archives."sourceRunId", task_workspace_archives."sourceEpoch")
        < (excluded."sourceRunCreatedAt", excluded."sourceRunId", excluded."sourceEpoch")`,
  [...order, manifest.id, manifest.size, manifest.sha256, hash, manifest.headSha])
  if (rowCount && current && current.id !== manifest.id) {
    await client.query(`UPDATE task_workspace_archive_objects SET "expiresAt"=now()+interval '1 day'
      WHERE "scopeHash"=$1 AND id=$2`, [hash, current.id])
  }
  return rowCount === 1
}

async function publishThreadArchive(client: PoolClient, hash: string, input: {
  threadId: string; issueId: string; createdAt: string; fence: TaskWorkspaceArchiveFence
  manifest: TaskWorkspaceArchiveManifest
}): Promise<boolean> {
  const { threadId, issueId, createdAt, fence, manifest } = input
  const { rows: [current] } = await client.query<{
    id: string; newer: boolean; sameFence: boolean; size: string; sha256: string; headSha: string
  }>(`
    SELECT id, size, sha256, "headSha",
      ("headRunCreatedAt","headRunId","headEpoch") >= ($4::timestamptz,$5::uuid,$6::int) AS newer,
      ("headRunId","headEpoch","headOperationId") = ($5::uuid,$6::int,$7::uuid) AS "sameFence"
    FROM task_workspace_archive_objects
    WHERE "scopeHash"=$1 AND "headThreadId"=$2 AND "headIssueId"=$3`,
  [hash, threadId, issueId, createdAt, fence.runId, fence.epoch, fence.operationId])
  if (current?.sameFence) return Number(current.size) === manifest.size && current.sha256 === manifest.sha256 && current.headSha === manifest.headSha
  if (current?.newer) return false

  const { rowCount: reserved } = await client.query(`SELECT id FROM task_workspace_archive_objects object
    WHERE "scopeHash"=$1 AND id=$2 AND size=$3 AND sha256=$4 AND "headSha"=$5 AND "deletedAt" IS NULL
      AND "headThreadId" IS NULL AND NOT EXISTS (SELECT 1 FROM task_workspace_archives prior
        WHERE prior."scopeHash"=object."scopeHash" AND prior."archiveId"=object.id) FOR UPDATE`,
  [hash, manifest.id, manifest.size, manifest.sha256, manifest.headSha])
  if (!reserved) return false
  if (current) await client.query(`UPDATE task_workspace_archive_objects SET
    "headThreadId"=NULL, "headIssueId"=NULL, "headRunId"=NULL, "headRunCreatedAt"=NULL,
    "headEpoch"=NULL, "headOperationId"=NULL, "expiresAt"=now()+interval '1 day'
    WHERE "scopeHash"=$1 AND id=$2`, [hash, current.id])
  // The old recovery process only selects expired receipts. An active head
  // must stay outside that expiry window during the additive rollout.
  await client.query(`UPDATE task_workspace_archive_objects SET
    "headThreadId"=$3, "headIssueId"=$4, "headRunCreatedAt"=$5, "headRunId"=$6,
    "headEpoch"=$7, "headOperationId"=$8, "expiresAt"='infinity'
    WHERE "scopeHash"=$1 AND id=$2`, [hash, manifest.id, threadId, issueId, createdAt, fence.runId, fence.epoch, fence.operationId])
  return true
}

/** Delete at most one expired unreachable object per call. Old IDs stay retired. */
export async function pruneTaskWorkspaceArchives(pool: Pool, signal: AbortSignal = AbortSignal.timeout(15_000)): Promise<boolean> {
  return withPoolTransaction(pool, async client => {
    const { rows: [object] } = await client.query<{ scopeHash: string; id: string; headThreadId: string | null }>(`
      SELECT o."scopeHash", o.id, o."headThreadId" FROM task_workspace_archive_objects o
      WHERE o."deletedAt" IS NULL AND (o."expiresAt" <= now() OR o."headRunId" IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.id=o."headThreadId" AND t.owner_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM task_workspace_archives a WHERE a."scopeHash"=o."scopeHash" AND a."archiveId"=o.id)
      ORDER BY o."expiresAt", o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED`)
    if (!object) return false

    // A Thread can outlive its Task. Lock unowned custody through deletion,
    // skipping transfers and the reverse lock order of ON DELETE SET NULL.
    if (object.headThreadId) {
      const unowned = await client.query('SELECT 1 FROM threads WHERE id=$1 AND owner_id IS NULL FOR SHARE SKIP LOCKED', [object.headThreadId])
      if (!unowned.rowCount) return false
    }
    // Legacy publishers also hold the reservation. Read their committed pointer after locking.
    const parts = [object.scopeHash, object.id]
    const legacy = await client.query('SELECT 1 FROM task_workspace_archives WHERE "scopeHash"=$1 AND "archiveId"=$2', parts)
    if (legacy.rowCount) return false

    await deleteArtifactObject(objectKey(object.scopeHash, object.id), signal, 'task-workspaces')
    await client.query(`UPDATE task_workspace_archive_objects SET "deletedAt"=now() WHERE "scopeHash"=$1 AND id=$2`, parts)
    return true
  })
}

type ArchiveHead = {
  id: string; size: string; sha256: string; headSha: string; runId: string
  epoch: number; operationId: string; consistent: boolean
}

/** Look up the selected Run's receipt, not the most recent archive on the Task. */
async function readWorkspaceArchiveHead(reader: Pool | PoolClient, input: {
  ownerId: string; workspaceId: string; issueId: string; repositoryKey: string; hash: string; sourceRunId: string
}): Promise<ArchiveHead | null> {
  const { ownerId, workspaceId, issueId, repositoryKey, hash, sourceRunId } = input
  const db = drizzle(reader)
  // An unauthorized/missing source yields no row; an authorized source with
  // no durable receipt yields a null id. Only the latter needs compatibility.
  const durable = sql`
    SELECT object.id, object.size, object.sha256, object."headSha",
      object."headRunId" AS "runId", object."headEpoch" AS epoch, object."headOperationId" AS "operationId",
      true AS consistent
    FROM ${agentRuns} r
    JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."issueId"=r."issueId"
    JOIN device_repos repo ON repo.id=m."repoId" AND repo."deviceId"=m."deviceId" AND repo."userId"=m."ownerId"
    JOIN ${issues} task ON task.id=m."issueId" AND task."workspaceId"=m."workspaceId" AND task."ownershipState"='bound'
    LEFT JOIN threads t ON t.id=r.thread_id AND t.owner_id=m."ownerId" AND t.workspace_id=m."workspaceId" AND t.issue_id=m."issueId"
    LEFT JOIN task_workspace_archive_objects object ON object."scopeHash"=${hash}
      AND object."headThreadId"=t.id AND object."headIssueId"=${issueId}
      AND object."headRunId"=r.id AND object."deletedAt" IS NULL
    WHERE r.id=${sourceRunId} AND m."ownerId"=${ownerId} AND m."workspaceId"=${workspaceId}
      AND m."issueId"=${issueId} AND repo."repoPath"=${repositoryKey} AND (r.thread_id IS NULL OR t.id IS NOT NULL)`

  const { rows: [head] } = await db.execute<ArchiveHead | { id: null }>(durable)
  if (!head) return null
  if (head.id !== null) return head

  // A park or scope change may commit between statements. Re-resolve the
  // authorized source and prefer its new durable head in the SAME snapshot
  // as the older pointer. Never treat the first miss as an authorization.
  const { rows: [fallback] } = await db.execute<ArchiveHead>(sql`
    WITH current_head AS (${durable})
    SELECT * FROM current_head WHERE id IS NOT NULL
    UNION ALL
    SELECT archive."archiveId" AS id, archive.size, archive.sha256, archive."headSha",
      archive."sourceRunId" AS "runId", archive."sourceEpoch" AS epoch, archive."sourceOperationId" AS "operationId",
      COALESCE(archive.size=object.size AND archive.sha256=object.sha256 AND archive."headSha"=object."headSha",false) AS consistent
    FROM current_head JOIN task_workspace_archives archive ON current_head.id IS NULL
      AND archive."ownerId"=${ownerId} AND archive."workspaceId"=${workspaceId}
      AND archive."issueId"=${issueId} AND archive."repositoryKey"=${repositoryKey}
      AND archive."sourceRunId"=${sourceRunId}
    LEFT JOIN task_workspace_archive_objects object ON object."scopeHash"=archive."scopeHash" AND object.id=archive."archiveId" AND object."deletedAt" IS NULL`)
  return fallback ?? null
}

export async function loadTaskWorkspaceArchive(reader: Pool | PoolClient, scope: TaskWorkspaceArchiveScope, sourceRunId: string,
  signal: AbortSignal = new AbortController().signal) {
  const { ownerId, workspaceId, issueId, repositoryKey, hash } = parseArchiveScope(scope)
  const row = await readWorkspaceArchiveHead(reader, { ownerId, workspaceId, issueId, repositoryKey, hash, sourceRunId })
  if (!row) return null
  if (!row.consistent) throw new Error('Task workspace archive metadata mismatch')
  const manifest = manifestSchema.parse({ ...row, size: Number(row.size) })
  const source = await getArtifactObjectStream(objectKey(hash, manifest.id), signal, 'task-workspaces')
  // The reader publishes its staged restore only after this stream finishes.
  return { manifest, source: { runId: row.runId, epoch: row.epoch, operationId: row.operationId }, stream: verifiedArchive(source, manifest) }
}

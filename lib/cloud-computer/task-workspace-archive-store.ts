import 'server-only'
import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { agentRuns, issues } from '@/lib/db/schema'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { deleteArtifactObject, getArtifactObjectStream, putArtifactObjectStream } from '@/lib/artifacts/storage'
import { TASK_WORKSPACE_ARCHIVE_DUE_SQL } from './task-workspace-archive-due'
import { readWorkspaceArchiveHead } from './task-workspace-archive-head'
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
export type TaskWorkspaceArchiveManifest = z.infer<typeof manifestSchema>
export type TaskWorkspaceArchiveFence = z.infer<typeof fenceSchema>

function scopeParts(scope: TaskWorkspaceArchiveScope) {
  const { ownerId, workspaceId, issueId, repositoryKey } = scopeSchema.parse(scope)
  return [ownerId, workspaceId, issueId, repositoryKey] as const
}

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

function scopeHash(scope: TaskWorkspaceArchiveScope) {
  return createHash('sha256').update(JSON.stringify(scopeParts(scope))).digest('hex')
}

export function taskWorkspaceArchiveKey(scope: TaskWorkspaceArchiveScope, archiveId: string): string {
  return objectKey(scopeHash(scope), uuid.parse(archiveId))
}

function objectKey(scope: string, id: string) {
  return `${TASK_WORKSPACE_PREFIX}${scope}/${id}${TASK_WORKSPACE_SUFFIX}`
}

const preparedArchive = Symbol('preparedTaskWorkspaceArchive')
type PreparedTaskWorkspaceArchive = Readonly<{ [preparedArchive]: string; manifest: Readonly<TaskWorkspaceArchiveManifest> }>

function verifiedArchive(source: ReadableStream<Uint8Array>, manifest: TaskWorkspaceArchiveManifest) {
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
  }))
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
  const hash = scopeHash(scope)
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
  const parts = scopeParts(scope)
  const hash = scopeHash(scope)
  if (prepared[preparedArchive] !== hash) return false
  const fence = fenceSchema.parse(rawFence)
  const { manifest } = prepared

  const [ownerId, workspaceId, issueId, repositoryKey] = parts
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
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows: [object] } = await client.query<{ scopeHash: string; id: string; headThreadId: string | null }>(`
      SELECT o."scopeHash", o.id, o."headThreadId" FROM task_workspace_archive_objects o
      WHERE ${TASK_WORKSPACE_ARCHIVE_DUE_SQL}
      ORDER BY o."expiresAt", o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED`)
    let deleted = false
    if (object) {
      const parts = [object.scopeHash, object.id]
      // A published head follows its Thread, not its optional Task. Hold the
      // object reservation used by publishers, then recheck Thread custody
      // under a shared row lock. A busy custody row is not an orphan; skip it
      // rather than deadlocking with Thread deletion and its SET NULL action.
      const unowned = object.headThreadId === null || (await client.query<{ ownerId: string | null }>(
        'SELECT owner_id AS "ownerId" FROM threads WHERE id=$1 FOR SHARE SKIP LOCKED',
        [object.headThreadId],
      )).rows[0]?.ownerId === null
      if (unowned) {
        const { rowCount: reachable } = await client.query(`SELECT 1 FROM task_workspace_archives
          WHERE "scopeHash"=$1 AND "archiveId"=$2`, parts)
        if (!reachable) {
          await deleteArtifactObject(objectKey(object.scopeHash, object.id), signal, 'task-workspaces')
          await client.query(`UPDATE task_workspace_archive_objects SET "deletedAt"=now() WHERE "scopeHash"=$1 AND id=$2`, parts)
          deleted = true
        }
      }
    }
    await client.query('COMMIT')
    return deleted
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

export async function sweepDueTaskWorkspaceArchives(pool: Pool) {
  const signal = AbortSignal.timeout(15_000)
  let removed = 0
  while (removed < 10 && await pruneTaskWorkspaceArchives(pool, signal)) removed++
  return removed
}

export async function loadTaskWorkspaceArchive(reader: Pool | PoolClient, scope: TaskWorkspaceArchiveScope, sourceRunId: string,
  signal: AbortSignal = new AbortController().signal) {
  const [ownerId, workspaceId, issueId, repositoryKey] = scopeParts(scope)
  const hash = scopeHash(scope)
  const row = await readWorkspaceArchiveHead(reader, { ownerId, workspaceId, issueId, repositoryKey, hash, sourceRunId })
  if (!row) return null
  if (!row.consistent) throw new Error('Task workspace archive metadata mismatch')
  const manifest = manifestSchema.parse({ ...row, size: Number(row.size) })
  const source = await getArtifactObjectStream(taskWorkspaceArchiveKey(scope, manifest.id), signal, 'task-workspaces')
  // The reader publishes its staged restore only after this stream finishes.
  return { manifest, source: { runId: row.runId, epoch: row.epoch, operationId: row.operationId }, stream: verifiedArchive(source, manifest) }
}

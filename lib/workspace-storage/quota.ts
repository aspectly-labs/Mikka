import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { loadWorkspaceEntitlements } from '@/lib/workspace-access'
import { resolveStoragePolicy, type StoragePolicy } from '@/lib/billing/resource-plan'

type Query = Pick<PoolClient, 'query'>
type Usage = { chatAttachmentBytes: number; driveBytes: number; uploadedLast24hBytes: number }

export class WorkspaceStorageError extends Error {
  constructor(readonly code: 'storageFull' | 'dailyQuotaExceeded', readonly detail:
    { usedBytes: number; limitBytes: number } | { used24hBytes: number; dailyLimitBytes: number }) {
    super(code)
  }

  get status() { return this.code === 'storageFull' ? 413 : 429 }
}

export async function readStoragePolicy(database: Query, workspaceId: string): Promise<StoragePolicy> {
  const [{ plan }, { rows: [override] }] = await Promise.all([
    loadWorkspaceEntitlements(workspaceId),
    database.query<{ storageLimitBytes: string | null; dailyUploadLimitBytes: string | null; largeAttachmentRetentionDays: number | null }>(
      'SELECT "storageLimitBytes","dailyUploadLimitBytes","largeAttachmentRetentionDays" FROM workspace_storage_overrides WHERE "workspaceId"=$1',
      [workspaceId],
    ),
  ])
  return resolveStoragePolicy(plan, {
    ...(override?.storageLimitBytes != null ? { storageLimitBytes: Number(override.storageLimitBytes) } : {}),
    ...(override?.dailyUploadLimitBytes != null ? { dailyUploadLimitBytes: Number(override.dailyUploadLimitBytes) } : {}),
    ...(override?.largeAttachmentRetentionDays != null ? { largeAttachmentRetentionDays: override.largeAttachmentRetentionDays } : {}),
  })
}

export async function readWorkspaceStorageUsage(database: Query, workspaceId: string): Promise<Usage> {
  const { rows: [row] } = await database.query<{ chat_bytes: string; drive_bytes: string; uploaded_bytes: string }>(
    'SELECT * FROM mikka_workspace_storage_usage($1)', [workspaceId],
  )
  return { chatAttachmentBytes: Number(row.chat_bytes), driveBytes: Number(row.drive_bytes), uploadedLast24hBytes: Number(row.uploaded_bytes) }
}

export async function storageTransaction<T>(database: Pick<Pool, 'connect'>, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await database.connect()
  try {
    await client.query('BEGIN')
    const value = await work(client)
    await client.query('COMMIT')
    return value
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

export function lockWorkspaceStorage(client: PoolClient, workspaceId: string) {
  return client.query("SELECT pg_advisory_xact_lock(hashtextextended('workspace-storage:' || $1::uuid::text, 0))", [workspaceId])
}

function checkCapacity(used: number, projected: number, policy: StoragePolicy) {
  if (projected > used && projected > policy.storageLimitBytes)
    throw new WorkspaceStorageError('storageFull', { usedBytes: used, limitBytes: policy.storageLimitBytes })
}

/** Call under the workspace lock in the transaction that grants or records the upload. */
export async function reserveWorkspaceUpload(client: PoolClient, workspaceId: string,
  size: number, kind: 'attachment' | 'drive', policy: StoragePolicy) {
  const usage = await readWorkspaceStorageUsage(client, workspaceId)
  const used = usage.chatAttachmentBytes + usage.driveBytes
  if (kind === 'attachment') checkCapacity(used, used + size, policy)
  if (usage.uploadedLast24hBytes + size > policy.dailyUploadLimitBytes)
    throw new WorkspaceStorageError('dailyQuotaExceeded', { used24hBytes: usage.uploadedLast24hBytes, dailyLimitBytes: policy.dailyUploadLimitBytes })

  await client.query('INSERT INTO workspace_storage_uploads("workspaceId","sizeBytes") VALUES($1,$2)',
    [workspaceId, size])
}

/** A Drive commit can replace a larger head or reuse bytes already present in another volume. */
export async function checkDriveStorage(client: PoolClient, workspaceId: string, volumeId: string, ownerId: string,
  manifest: readonly { sha256: string; sizeBytes: number }[], policy: StoragePolicy) {
  const usage = await readWorkspaceStorageUsage(client, workspaceId)
  const { rows: [row] } = await client.query<{ bytes: string }>(
    'SELECT mikka_workspace_drive_bytes($1,$2,$3,$4) AS bytes',
    [workspaceId, volumeId, ownerId, JSON.stringify(manifest)],
  )
  checkCapacity(usage.chatAttachmentBytes + usage.driveBytes, usage.chatAttachmentBytes + Number(row.bytes), policy)
}

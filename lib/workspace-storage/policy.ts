import 'server-only'
import type { PoolClient } from 'pg'
import { loadWorkspaceEntitlements } from '@/lib/workspace-access'
import { resolveStoragePolicy, type StoragePolicy } from '@/lib/billing/resource-plan'

export async function readStoragePolicy(database: Pick<PoolClient, 'query'>, workspaceId: string): Promise<StoragePolicy> {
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

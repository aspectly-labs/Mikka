import 'server-only'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { ApiSession } from '@/lib/api-auth'
import { ActionFailureError } from '@/lib/action-error'
import { MAX_ATTACHMENT_RETENTION_DAYS, STORAGE_WARNING_THRESHOLD } from '@/lib/billing/resource-plan'
import { governanceJson } from '@/lib/governance/http'
import { GovernanceError } from '@/lib/governance/errors'
import { pool } from '@/lib/db'
import { workspaceMembers } from '@/lib/db/workspace-schema'
import { armDueTimerAfterCommit } from '@/lib/due-timer'
import { workspaceListChanged } from '@/lib/live/lists'
import { accessibleProjectNames } from '@/lib/project-access'
import { withTaskWorkspace } from '@/lib/task-workspace'
import { lockWorkspaceStorage, readStoragePolicy, readWorkspaceStorageUsage, storageTransaction } from './quota'

const headers = { 'Cache-Control': 'private, no-store' }
const json = (body: unknown, status = 200) => Response.json(body, { status, headers })
const cursor = z.tuple([z.number().int().min(0), z.string().min(1).max(4096)])
const ids = z.object({ ids: z.array(z.uuid()).min(1).max(100) }).strict()

const retention = z.object({ largeAttachmentRetentionDays: z.number().int().min(1).max(MAX_ATTACHMENT_RETENTION_DAYS).nullable() }).strict()

type StorageItem = {
  id: string; name: string; size: number; media_type: string; source_kind: 'attachment' | 'drive'
  thread_id: string | null; thread_title: string | null; created_at: Date; deletable: boolean
}

export async function workspaceStorageResponse(request: Request, workspaceId: string, user: ApiSession['user']) {
  if (!z.uuid().safeParse(workspaceId).success) return json({ error: 'notFound' }, 404)
  try {
    return await withTaskWorkspace(user, workspaceId, async (workspace, tx) => {
      const [member] = await tx.select({ role: workspaceMembers.role }).from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, workspace.id), eq(workspaceMembers.userId, user.id))).limit(1)
      const admin = member?.role === 'admin'
      if (request.method === 'DELETE') {
        const parsed = ids.parse(await governanceJson(request))
        const selected = [...new Set(parsed.ids.map(id => id.toLowerCase()))]
        return storageTransaction(pool, async client => {
          await lockWorkspaceStorage(client, workspace.id)
          const { rows: [row] } = await client.query<{ removed: string[] | null }>(
            'SELECT mikka_storage_remove_attachments($1,$2,$3,$4) AS removed', [workspace.id, user.id, admin, selected],
          )
          if (!row.removed) return json({ error: 'notFound' }, 404)
          if (row.removed.length) {
            armDueTimerAfterCommit(client, 'account-deletions')
            await workspaceListChanged(client, workspace.id, ['workspace_settings'])
          }
          return json({ deletedIds: row.removed })
        })
      }
      if (request.method === 'PATCH') {
        if (!admin) return json({ error: 'notFound' }, 404)
        const input = retention.parse(await governanceJson(request))
        return storageTransaction(pool, async client => {
          await lockWorkspaceStorage(client, workspace.id)
          const policy = await readStoragePolicy(client, workspace.id)
          if (!policy.canManageRetention) return json({ error: 'notFound' }, 404)
          await client.query(`INSERT INTO workspace_storage_overrides("workspaceId","largeAttachmentRetentionDays") VALUES($1,$2)
            ON CONFLICT ("workspaceId") DO UPDATE SET "largeAttachmentRetentionDays"=EXCLUDED."largeAttachmentRetentionDays"`,
            [workspace.id, input.largeAttachmentRetentionDays])
          const updated = await readStoragePolicy(client, workspace.id)
          await client.query('SELECT mikka_storage_reschedule_attachments($1,$2)', [workspace.id, updated.largeAttachmentRetentionDays])
          armDueTimerAfterCommit(client, 'account-deletions')
          await workspaceListChanged(client, workspace.id, ['workspace_settings'])
          return json({ largeAttachmentRetentionDays: updated.largeAttachmentRetentionDays })
        })
      }
      const search = new URL(request.url).searchParams
      const limit = z.coerce.number().int().min(1).max(100).parse(search.get('limit') ?? 30)
      const raw = z.string().max(6000).nullable().parse(search.get('after'))
      const [afterSize, afterId] = raw ? cursor.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))) : [null, null]
      const projects = await accessibleProjectNames(user, workspace.id, tx)
      const [usage, policy, page] = await Promise.all([
        readWorkspaceStorageUsage(pool, workspace.id),
        readStoragePolicy(pool, workspace.id),
        pool.query<StorageItem>('SELECT * FROM mikka_storage_items($1,$2,$3,$4,$5,$6,$7)',
          [workspace.id, user.id, admin, projects.map(project => project.id), afterSize, afterId, limit + 1]),
      ])
      const selected = page.rows.slice(0, limit)
      const last = selected.at(-1)
      return json({
        ...usage, usedBytes: usage.chatAttachmentBytes + usage.driveBytes, limitBytes: policy.storageLimitBytes,
        dailyLimitBytes: policy.dailyUploadLimitBytes, warningThreshold: STORAGE_WARNING_THRESHOLD, canUpgrade: admin && policy.canUpgrade,
        largeAttachmentRetentionDays: policy.largeAttachmentRetentionDays, canManageRetention: admin && policy.canManageRetention,
        live: { ownerId: user.id, workspaceId: workspace.id, kind: 'workspace_settings' },
        nextCursor: last && page.rows.length > limit ? Buffer.from(JSON.stringify([last.size, last.id])).toString('base64url') : null,
        items: selected.map(row => ({ id: row.id, name: row.name, size: row.size, mediaType: row.media_type,
          sourceKind: row.source_kind, threadId: row.thread_id, threadTitle: row.thread_title,
          createdAt: row.created_at.toISOString(), deletable: row.deletable })),
      })
    })
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof GovernanceError) return json({ error: 'invalidRequest' }, 400)
    if (error instanceof ActionFailureError && error.code === 'workspaceAccessDenied') return json({ error: 'notFound' }, 404)
    throw error
  }
}

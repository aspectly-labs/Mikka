import 'server-only'
import type { Pool } from 'pg'
import { artifactFileName } from '@/lib/artifacts/limits'
import { tenantScopeWorkspaceIds, type TenantScope } from '@/lib/tenant-scope'
import { ACCOUNT_EXPORT_PAGE_SIZE, type ExportFile } from '@/lib/account/export-files'

type FileRow = Record<string, unknown> & { tenant: string | null }

/**
 * First tenant-table scoped readers: the artifact, run capture/checkpoint and
 * attachment metadata needed by account export. Authorization enters only
 * through TenantScope; each page refreshes live workspace membership and
 * Enterprise policy. Rows without an immutable tenant binding are quarantined.
 */
export async function* scopedAccountExportFileRows(scope: TenantScope, database: Pool, signal: AbortSignal): AsyncGenerator<ExportFile> {
  const userId = scope.userId
  async function* filePages<T extends FileRow>(spec: {
    select: string; from: string; where: string; order: [string, string] | [string]
  }, project: (row: T) => ExportFile, cursorOf: (row: T) => readonly unknown[]): AsyncGenerator<ExportFile> {
    let cursor: readonly unknown[] | null = null
    for (;;) {
      signal.throwIfAborted()
      const tenants = await tenantScopeWorkspaceIds(scope)
      const values: unknown[] = [userId, tenants]
      let text = `SELECT ${spec.select} FROM ${spec.from} WHERE ${spec.where}`
      if (cursor) {
        const [first, second] = spec.order
        text += second ? ` AND (${first},${second}) > (($${values.length + 1}),($${values.length + 2}))` : ` AND ${first} > ($${values.length + 1})`
        values.push(...cursor)
      }
      text += ` ORDER BY ${spec.order.join(',')} LIMIT ${ACCOUNT_EXPORT_PAGE_SIZE}`
      const rows = (await database.query<T>(text, values)).rows
      for (const row of rows) yield project(row)
      if (rows.length < ACCOUNT_EXPORT_PAGE_SIZE) return
      cursor = cursorOf(rows[rows.length - 1]!)
    }
  }

  yield* filePages<FileRow & { id: string; artifactId: string; kind: 'html' | 'markdown'; title: string; version: number; size: number; sha256: string }>({
    select: 'v.id,v."artifactId",a.kind,a.title,v.version,v.size,v.sha256,a."workspaceId" AS tenant',
    from: 'artifact_versions v JOIN artifacts a ON a.id=v."artifactId"',
    where: 'a."userId"=$1 AND a."workspaceId"=ANY($2::uuid[])',
    order: ['v."artifactId"', 'v.version'],
  }, row => ({ kind: 'artifact', id: row.id, artifactId: row.artifactId, version: row.version, workspaceId: row.tenant,
    name: artifactFileName(row.title, row.kind, row.version), contentType: row.kind === 'html' ? 'text/html' : 'text/markdown', size: row.size, sha256: row.sha256 }),
  row => [row.artifactId, row.version])

  yield* filePages<FileRow & { id: string; runId: string; status: string; contentType: string; size: number | null; sha256: string | null }>({
    select: 'c.id,c."runId",c.status,c."contentType",c.size,c.sha256,c."createdAt",r."workspaceId" AS tenant',
    from: 'run_captures c JOIN agent_runs r ON r.id=c."runId"',
    where: 'c."userId"=$1 AND r."userId"=$1 AND r."workspaceId"=ANY($2::uuid[])',
    order: ['c."createdAt"', 'c.id'],
  }, row => ({ kind: 'capture', id: row.id, runId: row.runId, workspaceId: row.tenant, name: `capture-${row.id}`, contentType: row.contentType,
    size: row.size, sha256: row.sha256, ...(row.status === 'ready' ? {} : { unavailable: `capture_${row.status}` }) }),
  row => [row.createdAt, row.id])

  yield* filePages<FileRow & { id: string; size: number; sha256: string; baseCommit: string; files: number; takenAt: Date; updatedAt: Date; unavailableReason: string | null }>({
    select: 'c."runId" AS id,octet_length(c.patch)::int AS size,encode(sha256(c.patch),\'hex\') AS sha256,c."baseCommit",c.files,c."takenAt",c."updatedAt",c."unavailableReason",r."workspaceId" AS tenant',
    from: 'run_checkpoints c JOIN agent_runs r ON r.id=c."runId"',
    where: 'c."userId"=$1 AND r."userId"=$1 AND r."workspaceId"=ANY($2::uuid[])',
    order: ['c."runId"'],
  }, row => ({ kind: 'checkpoint', id: row.id, runId: row.id, workspaceId: row.tenant, name: `run-${row.id}.patch.gz`, contentType: 'application/gzip',
    baseCommit: row.baseCommit, files: row.files, takenAt: row.takenAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    size: row.size, sha256: row.sha256, ...(row.unavailableReason ? { unavailable: `checkpoint_${row.unavailableReason}` } : {}) }),
  row => [row.id])

  yield* filePages<FileRow & { id: string; name: string; size: number; sha256: string; mediaType: string }>({
    select: 'id,name,size,sha256,"mediaType","workspaceId" AS tenant,"createdAt"',
    from: 'chat_attachments',
    where: '"userId"=$1 AND state=\'ready\' AND "removedAt" IS NULL AND "workspaceId"=ANY($2::uuid[])',
    order: ['"createdAt"', 'id'],
  }, row => ({ kind: 'attachment', id: row.id, workspaceId: row.tenant, name: row.name, contentType: row.mediaType, size: row.size, sha256: row.sha256 }),
  row => [row.createdAt, row.id])
}

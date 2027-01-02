import 'server-only'
import { and, eq, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { db, pool } from '@/lib/db'
import { artifacts, artifactVersions } from '@/lib/db/schema'
import { getArtifactObject } from '@/lib/artifacts/storage'
import { InteropError } from './errors'
import { aclParams, aclPredicate, admitPrincipal, requireInterop, type InteropPrincipal } from './principal'

const CONTENT_LIMIT = 256 * 1024
const uuid = z.uuid()
const listArtifactsSql = new PgDialect().sqlToQuery(sql`SELECT a.id,a.kind,a.title,a."runId",a."issueId",a."latestVersion",a."updatedAt" FROM ${artifacts} a
     WHERE a."workspaceId"=$1 AND ($2::uuid IS NULL OR a."runId"=$2) AND ($3::uuid IS NULL OR a."issueId"=$3)
       AND ${sql.raw(aclPredicate(5, '$1', 'artifact', 'a.id', 'canReadContent'))}
     ORDER BY a."updatedAt" DESC, a.id DESC LIMIT $4`).sql

export interface InteropArtifact { id: string; kind: string; title: string; runId: string | null; issueId: string | null; latestVersion: number; updatedAt: string }

/** Artifacts of the principal's tenant it may read, newest first. */
export async function listInteropArtifacts(principal: InteropPrincipal, input: { runId?: string; issueId?: string; limit?: number } = {}): Promise<InteropArtifact[]> {
  if ((input.runId !== undefined && !uuid.safeParse(input.runId).success) || (input.issueId !== undefined && !uuid.safeParse(input.issueId).success))
    throw new InteropError('interop_invalid_request')
  await admitPrincipal(principal)
  const limit = Math.max(1, Math.min(input.limit ?? 20, 100))
  const { rows } = await pool.query<{ id: string; kind: string; title: string; runId: string | null; issueId: string | null; latestVersion: number; updatedAt: Date }>(
    listArtifactsSql,
    [principal.workspaceId, input.runId ?? null, input.issueId ?? null, limit, ...aclParams(principal)])
  return rows.map(row => ({ ...row, updatedAt: row.updatedAt.toISOString() }))
}

/** One version of an artifact; the latest when `version` is omitted. Text is bounded. */
export async function readInteropArtifact(principal: InteropPrincipal, artifactId: string, version?: number): Promise<InteropArtifact & { version: number; content: string; truncated: boolean }> {
  if (!uuid.safeParse(artifactId).success || (version !== undefined && (!Number.isInteger(version) || version < 1))) throw new InteropError('interop_not_found')
  await admitPrincipal(principal)
  const [artifact] = await db.select({
    id: artifacts.id,
    kind: artifacts.kind,
    title: artifacts.title,
    runId: artifacts.runId,
    issueId: artifacts.issueId,
    latestVersion: artifacts.latestVersion,
    updatedAt: artifacts.updatedAt,
    workspaceId: artifacts.workspaceId,
  }).from(artifacts).where(eq(artifacts.id, artifactId))
  if (!artifact || artifact.workspaceId !== principal.workspaceId) throw new InteropError('interop_not_found')
  await requireInterop(principal, { kind: 'artifact', id: artifactId }, 'canReadContent')
  const selected = version ?? artifact.latestVersion
  const [row] = await db.select({
    storageKey: artifactVersions.storageKey,
    inlineContent: artifactVersions.inlineContent,
  }).from(artifactVersions).where(and(eq(artifactVersions.artifactId, artifactId), eq(artifactVersions.version, selected)))
  if (!row) throw new InteropError('interop_not_found')
  const full = row.inlineContent ?? await getArtifactObject(row.storageKey)
  const content = full.slice(0, CONTENT_LIMIT)
  const { workspaceId: _tenant, ...summary } = artifact
  return { ...summary, updatedAt: artifact.updatedAt.toISOString(), version: selected, content, truncated: full.length > content.length }
}

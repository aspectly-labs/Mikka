import 'server-only'
import { createHash } from 'node:crypto'
import { and, eq, getTableColumns, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { CaptureView } from '@mikka/protocol/capture'
import { profileSkillRunReportSchema } from '@mikka/protocol/skill'
import type { RunAgentProfile } from '@/lib/agent-runs'
import { getArtifactObjectBytes } from '@/lib/artifacts/storage'
import { db } from '@/lib/db'
import { runCaptureShares, runCaptures, users } from '@/lib/db/schema'
import { DEFAULT_PROFILE_MARK, resolveProfileMark } from '@/lib/factory/agent-profile-mark'
import { agentProfileSkillSource } from '@/lib/factory/agent-profile-skills'

type Row = typeof runCaptures.$inferSelect

export const captureViewColumns = {
  id: runCaptures.id, kind: runCaptures.kind, contentType: runCaptures.contentType, title: runCaptures.title,
  size: runCaptures.size, durationMs: runCaptures.durationMs, source: runCaptures.source, createdAt: runCaptures.createdAt,
}

export function captureView(row: Pick<Row, keyof typeof captureViewColumns>): CaptureView {
  return { id: row.id, kind: row.kind, contentType: row.contentType, title: row.title, size: row.size ?? 0, durationMs: row.durationMs ?? null, source: row.source, createdAt: row.createdAt.toISOString() }
}

const frozenSkillRef = z.object({
  id: z.string().min(1).max(160), name: z.string().min(1).max(80),
  version: z.number().int().positive().nullable().optional(), digest: z.string().max(64).nullable().optional(),
})
/** What the Profile selected, without its pinned body or any private path. */
export function configuredSkillRefs(raw: unknown) {
  const parsed = z.array(frozenSkillRef).max(24).safeParse(raw)
  if (!parsed.success) return []
  return parsed.data.slice(0, 12).map(skill => ({ id: skill.id, name: skill.name, version: skill.version ?? null,
    digest: skill.digest ?? null, source: agentProfileSkillSource(skill.id) }))
}
/** The daemon-reported loads only; assigned is never reported as used. */
export function loadedSkillRefs(raw: unknown) {
  const parsed = profileSkillRunReportSchema.safeParse(raw)
  return parsed.success ? parsed.data.loaded : []
}

export type RunAgentProfileMarkRow = RunAgentProfile & { roles?: unknown; description?: unknown; icon?: unknown; color?: unknown }
export function profileWithMark(row: RunAgentProfileMarkRow | null) {
  if (!row) return null
  const { roles, description, icon, color, ...profile } = row
  const mark = profile.profileId === 'default' ? DEFAULT_PROFILE_MARK : resolveProfileMark({
    name: typeof profile.name === 'string' ? profile.name : '',
    roles: Array.isArray(roles) ? roles.filter((role): role is string => typeof role === 'string') : [],
    description: typeof description === 'string' ? description : '',
  }, { icon, color })
  return { ...profile, ...mark }
}

const SHARE_PREFIX = 'mkc_'
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

async function captureWithBytes(row: Row | undefined) {
  if (!row) return null
  const bytes = row.inlineContent ? new Uint8Array(row.inlineContent)
    : row.storageKey ? await getArtifactObjectBytes(row.storageKey) : null
  return bytes ? { ...captureView(row), bytes } : null
}

/** The person's ready capture with its bytes. */
export async function readCapture(userId: string, captureId: string) {
  const [row] = await db.select().from(runCaptures)
    .where(and(eq(runCaptures.id, captureId), eq(runCaptures.userId, userId), eq(runCaptures.status, 'ready'))).limit(1)
  return captureWithBytes(row)
}

/** The capture a live share token opens. */
export async function sharedCapture(token: string) {
  if (!token.startsWith(SHARE_PREFIX)) return null
  // A deleted account cannot leave an anonymous back door: the same rule
  // artifacts apply (lib/artifacts/store.ts). Captures are owned by the person,
  // not by a workspace — `run_captures` has no workspaceId and its userId has
  // no foreign key — so the owner signal is the account row itself, not
  // workspace membership (a Personal-workspace owner has no membership row at
  // all). The deletion guard is checked too: it exists from the moment a
  // deletion is requested, before the `user` row goes. Both ride in this
  // statement so share authority and ready media stay one read.
  const [row] = await db.select(getTableColumns(runCaptures)).from(runCaptureShares)
    .innerJoin(runCaptures, eq(runCaptures.id, runCaptureShares.captureId))
    .where(and(
      eq(runCaptureShares.tokenHash, hashToken(token)), isNull(runCaptureShares.revokedAt), eq(runCaptures.status, 'ready'),
      sql`exists (select 1 from ${users} where ${users.id} = ${runCaptures.userId})`,
      sql`not exists (select 1 from "account_deletion_guards" where "subjectId" = ${runCaptures.userId})`,
    )).limit(1)
  return captureWithBytes(row)
}

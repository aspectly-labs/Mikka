import 'server-only'
import { createHash, randomBytes } from 'node:crypto'
import { and, eq, getTableColumns, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { CaptureView } from '@mikka/protocol/capture'
import { profileSkillRunReportSchema } from '@mikka/protocol/skill'
import type { RunAgentProfile } from '@/lib/agent-runs'
import { db } from '@/lib/db'
import { runCaptureShares, runCaptures, users } from '@/lib/db/schema'
import { DEFAULT_PROFILE_MARK, resolveProfileMark } from '@/lib/factory/agent-profile-mark'
import { agentProfileSkillSource } from '@/lib/factory/agent-profile-skills'

type Row = typeof runCaptures.$inferSelect

export function captureView(row: Pick<Row, 'id' | 'kind' | 'contentType' | 'title' | 'size' | 'durationMs' | 'source' | 'createdAt'>): CaptureView {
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

async function fileOf(getObjectBytes: (key: string) => Promise<Uint8Array<ArrayBuffer>>, row: Pick<Row, 'storageKey' | 'inlineContent'>): Promise<Uint8Array<ArrayBuffer> | null> {
  if (row.inlineContent) return new Uint8Array(row.inlineContent)
  return row.storageKey ? await getObjectBytes(row.storageKey) : null
}

/** The person's ready capture with its bytes. */
async function queryReadCapture(getObjectBytes: (key: string) => Promise<Uint8Array<ArrayBuffer>>, userId: string, captureId: string) {
  const [row] = await db.select().from(runCaptures)
    .where(and(eq(runCaptures.id, captureId), eq(runCaptures.userId, userId), eq(runCaptures.status, 'ready'))).limit(1)
  if (!row) return null
  const bytes = await fileOf(getObjectBytes, row)
  return bytes ? { ...captureView(row), bytes } : null
}

/** A new link anyone can open; returns the token once. */
export async function createCaptureShare(userId: string, captureId: string): Promise<{ token: string } | null> {
  const [row] = await db.select({ id: runCaptures.id }).from(runCaptures)
    .where(and(eq(runCaptures.id, captureId), eq(runCaptures.userId, userId), eq(runCaptures.status, 'ready'))).limit(1)
  if (!row) return null
  const token = `${SHARE_PREFIX}${randomBytes(24).toString('base64url')}`
  await db.insert(runCaptureShares).values({ id: crypto.randomUUID(), captureId, tokenHash: hashToken(token), createdBy: userId })
  return { token }
}

/** Ends every live link to the capture. */
export async function revokeCaptureShares(userId: string, captureId: string): Promise<number> {
  const revoked = await db.update(runCaptureShares).set({ revokedAt: new Date() })
    .where(and(eq(runCaptureShares.captureId, captureId), isNull(runCaptureShares.revokedAt), sql`exists (select 1 from ${runCaptures} where ${runCaptures.id} = ${runCaptureShares.captureId} and ${runCaptures.userId} = ${userId})`))
    .returning({ id: runCaptureShares.id })
  return revoked.length
}

/** The capture a live share token opens. */
async function querySharedCapture(getObjectBytes: (key: string) => Promise<Uint8Array<ArrayBuffer>>, token: string) {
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
  if (!row) return null
  const bytes = await fileOf(getObjectBytes, row)
  return bytes ? { ...captureView(row), bytes } : null
}

export function createCaptureReads(deps: { getObjectBytes: (key: string) => Promise<Uint8Array<ArrayBuffer>> }) {
  return {
    readCapture: (userId: string, captureId: string) => queryReadCapture(deps.getObjectBytes, userId, captureId),
    sharedCapture: (token: string) => querySharedCapture(deps.getObjectBytes, token),
  }
}

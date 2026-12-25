import 'server-only'
import { createHash, randomBytes } from 'node:crypto'
import { and, asc, eq, getTableColumns, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Pool } from 'pg'
import type { CaptureView } from '@mikka/protocol/capture'
import { runSkillPrompt } from '@mikka/protocol/run'
import { profileSkillRunReportSchema } from '@mikka/protocol/skill'
import type { RunAgentProfile } from '@/lib/agent-runs'
import { db, pool } from '@/lib/db'
import { agentRuns, runCaptureShares, runCaptures, users } from '@/lib/db/schema'
import { executionIdentitySchema } from '@/lib/execution-identity'
import { DEFAULT_PROFILE_MARK, resolveProfileMark } from '@/lib/factory/agent-profile-mark'
import { agentProfileSkillSource } from '@/lib/factory/agent-profile-skills'
import { modelRoutingEvidenceSchema } from '@/lib/thread-execution-identity-view'
import { jsonbPath, jsonbSafeBool } from '../primitives/jsonb-predicates'

type Row = typeof runCaptures.$inferSelect

interface CaptureReadDeps<TSubmission extends { createdAt: Date }> {
  getObjectBytes: (key: string) => Promise<Uint8Array<ArrayBuffer>>
  runSubmissions: (database: Pool, userId: string, runIds: readonly string[]) => Promise<TSubmission[]>
}

export function captureView(row: Pick<Row, 'id' | 'kind' | 'contentType' | 'title' | 'size' | 'durationMs' | 'source' | 'createdAt'>): CaptureView {
  return { id: row.id, kind: row.kind, contentType: row.contentType, title: row.title, size: row.size ?? 0, durationMs: row.durationMs ?? null, source: row.source, createdAt: row.createdAt.toISOString() }
}

const frozenSkillRef = z.object({
  id: z.string().min(1).max(160), name: z.string().min(1).max(80),
  version: z.number().int().positive().nullable().optional(), digest: z.string().max(64).nullable().optional(),
})
/** What the Profile selected, without its pinned body or any private path. */
function configuredSkillRefs(raw: unknown) {
  const parsed = z.array(frozenSkillRef).max(24).safeParse(raw)
  if (!parsed.success) return []
  return parsed.data.slice(0, 12).map(skill => ({ id: skill.id, name: skill.name, version: skill.version ?? null,
    digest: skill.digest ?? null, source: agentProfileSkillSource(skill.id) }))
}
/** The daemon-reported loads only; assigned is never reported as used. */
function loadedSkillRefs(raw: unknown) {
  const parsed = profileSkillRunReportSchema.safeParse(raw)
  return parsed.success ? parsed.data.loaded : []
}

type RunAgentProfileMarkRow = RunAgentProfile & { roles?: unknown; description?: unknown; icon?: unknown; color?: unknown }
function profileWithMark(row: RunAgentProfileMarkRow | null) {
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

/**
 * What a run produced, for the acceptance view: its ready captures and the
 * documents it handed over, oldest first. Null when the run is not the
 * person's own.
 */
async function queryRunEvidence<TSubmission extends { createdAt: Date }>(
  deps: CaptureReadDeps<TSubmission>,
  userId: string,
  runId: string,
) {
  const [run] = await db.select({ id: agentRuns.id, status: agentRuns.status, issueId: agentRuns.issueId, botId: agentRuns.botId,
    // Evidence-only entry provenance (lib/run-origin.ts): owner-only acceptance
    // reads may see it; lists, chat, events, logs and analytics never do.
    origin: agentRuns.origin, originRef: agentRuns.originRef,
    harness: sql<string | null>`${agentRuns.agentDefinition}->>'harness'`,
    model: sql<string | null>`${agentRuns.agentDefinition}->>'model'`,
    executionIdentity: sql<unknown>`${agentRuns.agentDefinition}->'executionIdentity'`,
    modelRouting: sql<unknown>`${agentRuns.agentDefinition}->'modelDispatch'->'routing'`,
    // The model followed the dispatching chat's own (decision 2026-11-15-1630); null when someone named it or on older runs.
    modelFollowed: jsonbSafeBool(jsonbPath(agentRuns.agentDefinition, 'modelDispatch'), 'followed'),
    // What the prompt carried of the run's skills; a body it only deferred is
    // shown beside the run so the person knows a skill waited on a file read.
    skillPrompt: sql<unknown>`${agentRuns.report}->'skillPrompt'`,
    // The mark is presentation, not part of the frozen receipt: the Profile's current one, else derived from the frozen public summary.
    agentProfile: sql<RunAgentProfileMarkRow | null>`case when ${agentRuns.agentDefinition}->'agentProfile' is null then null else jsonb_build_object(
      'profileId',${agentRuns.agentDefinition}->'agentProfile'->'profileId','name',${agentRuns.agentDefinition}->'agentProfile'->'name',
      'version',${agentRuns.agentDefinition}->'agentProfile'->'version','digest',${agentRuns.agentDefinition}->'agentProfile'->'digest',
      'source',${agentRuns.agentDefinition}->'agentProfile'->'source','reason',${agentRuns.agentDefinition}->'agentProfile'->'reason',
      'roles',${agentRuns.agentDefinition}->'agentProfile'->'definition'->'roles','description',${agentRuns.agentDefinition}->'agentProfile'->'definition'->'description',
      'icon',(select p.icon from factory_agent_profiles p where p.id::text=${agentRuns.agentDefinition}->'agentProfile'->>'profileId' and p."ownerId"=${agentRuns.userId}),
      'color',(select p.color from factory_agent_profiles p where p.id::text=${agentRuns.agentDefinition}->'agentProfile'->>'profileId' and p."ownerId"=${agentRuns.userId})) end`,
    // Only frozen, non-secret references: the pinned bodies stay out of this
    // response. `loadedSkills` comes from the daemon's own load receipts.
    agentSkills: sql<unknown>`case when jsonb_typeof(${agentRuns.agentDefinition}->'agentProfile'->'skills')='array' then (
      select coalesce(jsonb_agg(jsonb_build_object('id',skill->>'id','name',skill->>'name','version',skill->'version','digest',skill->>'digest')),'[]'::jsonb)
      from jsonb_array_elements(${agentRuns.agentDefinition}->'agentProfile'->'skills') skill) else '[]'::jsonb end`,
    profileSkillReport: sql<unknown>`${agentRuns.report}->'profileSkills'`,
    credentialType: sql<'subscription' | 'api_key' | 'unknown'>`CASE WHEN ${agentRuns.agentDefinition}->'apiKey' IS NOT NULL AND ${agentRuns.agentDefinition}->'apiKey'<>'null'::jsonb THEN 'api_key' WHEN ${agentRuns.agentDefinition}->'subscription' IS NOT NULL AND ${agentRuns.agentDefinition}->'subscription'<>'null'::jsonb THEN 'subscription' ELSE 'unknown' END`,
    subscriptionRoute: sql<string | null>`${agentRuns.agentDefinition}->'subscription'->>'route'` })
    .from(agentRuns).where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId))).limit(1)
  if (!run) return null
  // This is the frozen provenance of completed work, not a live resource
  // authorization check. Schema projection strips private/unknown fields.
  const identity = executionIdentitySchema.safeParse(run.executionIdentity)
  const routing = modelRoutingEvidenceSchema.safeParse(run.modelRouting)
  // Names for the identity's references, so the owner reads people and machines, not IDs.
  const labels = identity.success ? await (await import('@/lib/execution-identity-labels')).executionIdentityLabels(pool, (await import('@/lib/workspace-db')).workspacePool, userId, identity.data) : null
  const captures = await db.select({
    id: runCaptures.id, kind: runCaptures.kind, contentType: runCaptures.contentType, title: runCaptures.title,
    size: runCaptures.size, durationMs: runCaptures.durationMs, source: runCaptures.source, createdAt: runCaptures.createdAt,
  }).from(runCaptures)
    .where(and(eq(runCaptures.runId, runId), eq(runCaptures.userId, userId), eq(runCaptures.status, 'ready'))).orderBy(asc(runCaptures.createdAt))
  const documents = await deps.runSubmissions(pool, userId, [runId])
  const recording = await db.select({ id: runCaptures.id }).from(runCaptures)
    .where(and(eq(runCaptures.runId, runId), eq(runCaptures.userId, userId), eq(runCaptures.status, 'recording'))).limit(1)
  // `skillPrompt` is dropped here and re-added parsed below, so the response
  // never carries the raw report value.
  const { agentSkills, profileSkillReport, skillPrompt: rawSkillPrompt, ...runView } = run
  const skills = runSkillPrompt.safeParse(rawSkillPrompt)
  return {
    run: { ...runView, agentProfile: profileWithMark(run.agentProfile),
      configuredSkills: configuredSkillRefs(agentSkills), loadedSkills: loadedSkillRefs(profileSkillReport),
      executionIdentity: identity.success ? identity.data : null, labels, modelRouting: routing.success ? routing.data : null,
      // Workspace skills this prompt inlined or deferred, distinct from the
      // Profile Skills above that the agent loads on demand.
      skillPrompt: skills.success ? skills.data : null },
    recording: recording.length > 0,
    captures: captures.map(captureView),
    artifacts: documents.map(document => ({ ...document, createdAt: document.createdAt.toISOString() })),
  }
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

export function createCaptureReads<TSubmission extends { createdAt: Date }>(deps: CaptureReadDeps<TSubmission>) {
  return {
    runEvidence: (userId: string, runId: string) => queryRunEvidence(deps, userId, runId),
    readCapture: (userId: string, captureId: string) => queryReadCapture(deps.getObjectBytes, userId, captureId),
    sharedCapture: (token: string) => querySharedCapture(deps.getObjectBytes, token),
  }
}

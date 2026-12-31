import 'server-only'
import { createHash } from 'node:crypto'
import { and, asc, eq, getTableColumns, inArray, isNull, lt, sql } from 'drizzle-orm'
import { causeFields } from '@mikka/protocol/coded-error'
import {
  CAPTURE_EXTENSIONS, CAPTURE_MAX_BYTES, RECORDING_MAX_SECONDS, captureKind, captureProblem, cleanCaptureTitle, recordingStep, sniffCaptureType,
  type CaptureContentType, type CaptureSource, type CaptureUploadRequest, type CaptureUploadResponse, type CaptureView, type RecordingStep,
} from '@mikka/protocol/capture'
import { runSkillPrompt } from '@mikka/protocol/run'
import { withAccountWrite } from '@/lib/account/write-guard'
import { db, pool, withDatabaseClient, withDatabaseTransaction } from '@/lib/db'
import { agentRuns, runCaptureSteps, runCaptures } from '@/lib/db/schema'
import { executionIdentitySchema } from '@/lib/execution-identity'
import { modelRoutingEvidenceSchema } from './model-routing'
import { artifactStorage, deleteArtifactObject, getArtifactObjectBytes, headArtifactObject, ObjectStorageReadError, presignArtifactPut, putArtifactObject, type ArtifactObjectHead } from '@/lib/artifacts/storage'
import { runArtifactSubmissions } from '@/lib/artifacts/run-submissions'
import { taskActivityChanged } from '@/lib/factory/activity-live'
import { jsonbPath, jsonbSafeBool } from '../primitives/jsonb-predicates'
import { captureView, captureViewColumns, configuredSkillRefs, loadedSkillRefs, profileWithMark, type RunAgentProfileMarkRow } from './capture-reads'
import { currentRecording, failRecording, markRecordingStarted, openRecording, RECORDING_STEPS_MAX, recordStep, recordingSteps, runRecordings, type CaptureOwner } from './recording-store'

export { currentRecording, failRecording, markRecordingStarted, openRecording, recordStep, recordingSteps, runRecordings, type CaptureOwner }
export { readCapture, sharedCapture } from './capture-reads'

// Screenshots and screen recordings in Neon (whose, which run, share links)
// with their files in the artifacts bucket. Every read is scoped to the run's
// owner, or to a live share token; teammates never see a thread's captures
// (R-62), only what the thread hands over.

export type CaptureError = { error: 'invalid' | 'too_large' | 'not_found' | 'conflict' | 'unavailable'; message: string }

/** How long an announced upload may take before its slot is dropped. */
const UPLOAD_TTL_MS = 15 * 60_000
/** Uploads a run may have open at once. */
const MAX_OPEN_UPLOADS = 10
/** Inline storage and self-hosted relays stay below the platform's request limit. */
export const INLINE_UPLOAD_MAX_BYTES = 4_000_000

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const storageKey = (owner: CaptureOwner, id: string, contentType: CaptureContentType) => `${owner.userId}/runs/${owner.runId}/captures/${id}.${CAPTURE_EXTENSIONS[contentType]}`

type Row = typeof runCaptures.$inferSelect

function stepRows(captureId: string, userId: string, steps: readonly RecordingStep[]) {
  return steps.map(step => ({
    id: crypto.randomUUID(), captureId, userId,
    atMs: step.atMs, durationMs: step.durationMs ?? null, label: cleanCaptureTitle(step.label), source: step.source,
  }))
}

/** Puts checked bytes where files go and returns the columns that point at them. */
async function place(owner: CaptureOwner, id: string, bytes: Uint8Array, contentType: CaptureContentType, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const key = storageKey(owner, id, contentType)
  const storage = artifactStorage()
  // The file goes up before the row says ready, so a ready row never points at a missing object.
  if (storage === 'r2') await putArtifactObject(key, bytes.buffer instanceof ArrayBuffer ? bytes as Uint8Array<ArrayBuffer> : new Uint8Array(bytes), contentType, signal)
  signal?.throwIfAborted()
  return { storageKey: key, inlineContent: storage === 'inline' ? Buffer.from(bytes) : null, size: bytes.length, sha256: sha256(bytes) }
}

/** Stores a finished file as a ready capture of the run. */
export async function saveCapture(owner: CaptureOwner, input: { bytes: Uint8Array; title: string; source: CaptureSource; durationMs?: number }): Promise<CaptureView | CaptureError> {
  return withAccountWrite(owner.userId, () => writableSaveCapture(owner, input))
}

async function writableSaveCapture(owner: CaptureOwner, input: { bytes: Uint8Array; title: string; source: CaptureSource; durationMs?: number }): Promise<CaptureView | CaptureError> {
  const contentType = sniffCaptureType(input.bytes)
  const problem = captureProblem(input.bytes)
  if (!contentType || problem) return { error: contentType ? 'too_large' : 'invalid', message: problem ?? 'Not a capture.' }
  const title = cleanCaptureTitle(input.title)
  if (!title) return { error: 'invalid', message: 'A title is required.' }
  const id = crypto.randomUUID()
  const file = await place(owner, id, input.bytes, contentType)
  const [row] = await db.insert(runCaptures).values({
    id, userId: owner.userId, runId: owner.runId, issueId: owner.issueId, botId: owner.botId,
    kind: captureKind(contentType), contentType, source: input.source, status: 'ready', title, durationMs: input.durationMs ?? null, ...file,
  }).returning(captureViewColumns)
  taskActivityChanged(db, owner.runId)
  return captureView(row)
}

// --- Daemon uploads -----------------------------------------------------------

async function deleteCaptureObject(key: string, context: string, signal?: AbortSignal) {
  try { await deleteArtifactObject(key, signal) }
  catch (error) { console.warn(`[capture ${context}] object cleanup failed`, { causes: causeFields(error) }) }
}

/** Drops the run's announced uploads that never completed, and their objects. */
async function dropStaleUploads(owner: CaptureOwner) {
  const stale = await db.update(runCaptures).set({ status: 'failed', error: 'Upload not completed in time', inlineContent: null, updatedAt: new Date() })
    .where(and(eq(runCaptures.runId, owner.runId), eq(runCaptures.userId, owner.userId), eq(runCaptures.status, 'uploading'), lt(runCaptures.expiresAt, new Date())))
    .returning({ storageKey: runCaptures.storageKey })
  if (artifactStorage() === 'r2') {
    for (const row of stale) if (row.storageKey) await deleteCaptureObject(row.storageKey, 'stale upload')
  }
}

/** Reserves a capture for a file the daemon is about to send and says where to send it. */
export async function beginUpload(owner: CaptureOwner, input: CaptureUploadRequest, buffered = false): Promise<CaptureUploadResponse | CaptureError> {
  return withAccountWrite(owner.userId, () => writableBeginUpload(owner, input, buffered))
}

async function writableBeginUpload(owner: CaptureOwner, input: CaptureUploadRequest, buffered: boolean): Promise<CaptureUploadResponse | CaptureError> {
  const kind = captureKind(input.contentType)
  if (input.size > CAPTURE_MAX_BYTES[kind]) return { error: 'too_large', message: `At most ${CAPTURE_MAX_BYTES[kind]} bytes for a ${kind}.` }
  const throughServer = buffered || artifactStorage() === 'inline'
  if (throughServer && input.size > INLINE_UPLOAD_MAX_BYTES) return { error: 'too_large', message: `At most ${INLINE_UPLOAD_MAX_BYTES} bytes for a server upload.` }
  const title = cleanCaptureTitle(input.title)
  if (!title) return { error: 'invalid', message: 'A title is required.' }
  await dropStaleUploads(owner)
  const id = input.captureId ?? crypto.randomUUID()
  // Keep untrusted uploads separate from the immutable evidence namespace so
  // a bucket lifecycle rule can expire even a replayed presigned upload.
  const key = `capture-uploads/${storageKey(owner, id, input.contentType)}`
  const expiresAt = new Date(Date.now() + UPLOAD_TTL_MS)
  const reserved = await db.transaction(async tx => {
    // Serialize reservation with the run's terminal transition. The route's
    // initial authentication alone cannot prevent a begin/end race.
    const [run] = await tx.select({ id: agentRuns.id }).from(agentRuns).where(and(
      eq(agentRuns.id, owner.runId), eq(agentRuns.userId, owner.userId),
      inArray(agentRuns.status, ['preparing', 'running', 'waiting_input', 'finishing']), isNull(agentRuns.stopRequestedAt),
    )).for('update')
    if (!run) return 'not_found' as const
    const [{ open }] = await tx.select({ open: sql<number>`count(*)::int` }).from(runCaptures)
      .where(and(eq(runCaptures.runId, owner.runId), eq(runCaptures.status, 'uploading')))
    if (open >= MAX_OPEN_UPLOADS) return 'conflict' as const
    const inserted = await tx.insert(runCaptures).values({
      id, userId: owner.userId, runId: owner.runId, issueId: owner.issueId, botId: owner.botId,
      kind, contentType: input.contentType, source: 'local', status: 'uploading', title,
      storageKey: key, size: input.size, sha256: input.sha256, durationMs: input.durationMs ?? null, expiresAt,
    }).onConflictDoNothing().returning({ id: runCaptures.id })
    if (!inserted.length) return 'conflict' as const
    if (input.steps?.length) await tx.insert(runCaptureSteps).values(stepRows(id, owner.userId, input.steps))
    return null
  })
  if (reserved) return { error: reserved, message: reserved === 'conflict' ? 'Too many uploads in progress for this run.' : 'Run is no longer accepting uploads.' }
  if (throughServer) return { captureId: id, upload: { target: 'server' } }
  const seconds = Math.floor((expiresAt.getTime() - Date.now()) / 1000)
  if (seconds < 1) return { error: 'unavailable', message: 'Upload expired.' }
  const signed = await presignArtifactPut(key, input.contentType, seconds, input.size)
  return { captureId: id, upload: { target: 'storage', ...signed } }
}

async function openUpload(owner: CaptureOwner, captureId: string) {
  const [row] = await db.select({
    id: runCaptures.id, source: runCaptures.source, storageKey: runCaptures.storageKey,
    contentType: runCaptures.contentType, size: runCaptures.size, expiresAt: runCaptures.expiresAt,
  }).from(runCaptures).where(and(
    eq(runCaptures.id, captureId), eq(runCaptures.runId, owner.runId), eq(runCaptures.userId, owner.userId), eq(runCaptures.status, 'uploading'),
  )).limit(1)
  return row && row.expiresAt && row.expiresAt.getTime() > Date.now() ? row : null
}

/** Reissue a target only for the same already-reserved, unexpired upload. */
export async function resumeUpload(owner: CaptureOwner, captureId: string, buffered = false): Promise<CaptureUploadResponse | CaptureError> {
  return withAccountWrite(owner.userId, () => writableResumeUpload(owner, captureId, buffered))
}

async function writableResumeUpload(owner: CaptureOwner, captureId: string, buffered: boolean): Promise<CaptureUploadResponse | CaptureError> {
  const row = await openUpload(owner, captureId)
  // A reservation without an announced size could never be checked at completion.
  if (!row || row.source !== 'local' || !row.storageKey || !row.expiresAt || !row.size) return { error: 'not_found', message: 'No open upload with that id for this run.' }
  if (buffered && row.size > INLINE_UPLOAD_MAX_BYTES) return { error: 'too_large', message: 'Too large for a server upload.' }
  if (buffered || artifactStorage() === 'inline') return { captureId, upload: { target: 'server' } }
  const seconds = Math.floor((row.expiresAt.getTime() - Date.now()) / 1000)
  if (seconds < 1) return { error: 'not_found', message: 'Upload expired.' }
  return { captureId, upload: { target: 'storage', ...await presignArtifactPut(row.storageKey, row.contentType, seconds, row.size) } }
}

/** Stage bounded bytes until completeUpload checks the hash and media type,
 * then publishes the verified file in the configured storage. */
export async function receiveUpload(owner: CaptureOwner, captureId: string, bytes: Uint8Array, buffered = false): Promise<{ ok: true } | CaptureError> {
  if (!buffered && artifactStorage() !== 'inline') return { error: 'conflict', message: 'Send the file to the upload URL instead.' }
  if (bytes.length > INLINE_UPLOAD_MAX_BYTES) return { error: 'too_large', message: 'Too large for a server upload.' }
  const row = await openUpload(owner, captureId)
  if (!row || row.source !== 'local') return { error: 'not_found', message: 'No open upload with that id for this run.' }
  if (bytes.length !== row.size) return { error: 'invalid', message: `Expected ${row.size} bytes.` }
  const updated = await db.update(runCaptures).set({ inlineContent: Buffer.from(bytes), updatedAt: new Date() })
    .where(and(eq(runCaptures.id, row.id), eq(runCaptures.status, 'uploading'))).returning({ id: runCaptures.id })
  return updated.length ? { ok: true } : { error: 'conflict', message: 'The upload already ended.' }
}

/**
 * Checks what arrived against what was announced (size, hash, the type the
 * bytes show, the limit) and only then makes it a capture. A file that fails
 * is deleted.
 */
export async function completeUpload(owner: CaptureOwner, captureId: string): Promise<CaptureView | CaptureError> {
  return withAccountWrite(owner.userId, () => writableCompleteUpload(owner, captureId))
}

async function writableCompleteUpload(owner: CaptureOwner, captureId: string): Promise<CaptureView | CaptureError> {
  // A lost success response is safe to retry for the original upload window.
  const ownedUpload = and(eq(runCaptures.id, captureId), eq(runCaptures.runId, owner.runId),
    eq(runCaptures.userId, owner.userId), eq(runCaptures.source, 'local'))
  const unexpired = sql`${runCaptures.expiresAt} > now()`
  const [row] = await db.select({
    ...captureViewColumns, status: runCaptures.status, storageKey: runCaptures.storageKey,
    expiresAt: runCaptures.expiresAt, sha256: runCaptures.sha256,
    inlineContent: sql<Row['inlineContent']>`case when ${runCaptures.status} = 'uploading' then ${runCaptures.inlineContent} end`,
  }).from(runCaptures).where(and(ownedUpload, unexpired,
    inArray(runCaptures.status, ['uploading', 'ready']))).limit(1)
  if (row?.status === 'ready') return captureView(row)
  if (!row?.storageKey || !row.expiresAt || row.expiresAt.getTime() <= Date.now() || !row.size) {
    return { error: 'not_found', message: 'No open upload with that id for this run.' }
  }
  const stagingKey = row.storageKey

  // Only a lost conditional update needs a fresh read of the other writer's result.
  const readyUpload = async () => (await db.select(captureViewColumns).from(runCaptures).where(and(
    ownedUpload, unexpired, eq(runCaptures.status, 'ready'),
  )).limit(1))[0]
  const storage = artifactStorage()
  /** Ends the upload over a file that cannot be a capture; a concurrent winner still answers. */
  const failUpload = async (problem: string): Promise<CaptureView | CaptureError> => {
    const failed = await db.update(runCaptures).set({ status: 'failed', error: problem, inlineContent: null, updatedAt: new Date() })
      .where(and(eq(runCaptures.id, row.id), eq(runCaptures.status, 'uploading'))).returning({ id: runCaptures.id })
    if (storage === 'r2' && failed.length) await deleteCaptureObject(stagingKey, 'rejected upload')
    if (!failed.length) {
      const winner = await readyUpload()
      if (winner) return captureView(winner)
    }
    return { error: 'invalid', message: problem }
  }
  let bytes = row.inlineContent ? new Uint8Array(row.inlineContent) : null
  if (!bytes && storage === 'r2') {
    // The bucket's own metadata is read before any byte of the file: a replayed
    // signed PUT may have stored more than the announcement allowed, and such a
    // file is refused without ever being loaded into memory.
    let head: ArtifactObjectHead | null = null
    try {
      head = await headArtifactObject(stagingKey)
    } catch (error) {
      console.warn('[capture upload] object metadata unavailable', { causes: causeFields(error) })
      return { error: 'unavailable', message: 'Capture storage is unavailable. Retry the upload completion.' }
    }
    if (!head) return { error: 'not_found', message: 'The file has not arrived.' }
    // A provider that reports no length still has its bytes checked below.
    if (head.size !== null && head.size !== row.size) return failUpload(`Expected ${row.size} bytes, got ${head.size}.`)
    try {
      // Bounded by the announcement: the uploader may still grow its staging
      // object until the signature expires, and only one byte more is read.
      bytes = await getArtifactObjectBytes(stagingKey, row.size)
    } catch (error) {
      if (!(error instanceof ObjectStorageReadError && error.code === 404)) {
        console.warn('[capture upload] object read unavailable', { causes: causeFields(error) })
        return { error: 'unavailable', message: 'Capture storage is unavailable. Retry the upload completion.' }
      }
    }
  }
  if (!bytes) return { error: 'not_found', message: 'The file has not arrived.' }
  const problem = bytes.length !== row.size ? `Expected ${row.size} bytes, got ${bytes.length}.`
    : sha256(bytes) !== row.sha256 ? 'The file does not match its sha256.'
      : captureProblem(bytes, row.contentType)
  if (problem) return failUpload(problem)
  // A presigned PUT remains usable until expiry. Publish the verified bytes
  // under a fresh key the uploader cannot overwrite; also persist the exact
  // checked bytes for inline uploads in case a second PUT races completion.
  const verifiedKey = storage === 'r2' ? storageKey(owner, crypto.randomUUID(), row.contentType) : row.storageKey
  if (storage === 'r2') await putArtifactObject(verifiedKey, new Uint8Array(bytes), row.contentType)
  const [ready] = await db.update(runCaptures).set({ status: 'ready', storageKey: verifiedKey, inlineContent: storage === 'inline' ? Buffer.from(bytes) : null, updatedAt: new Date() })
    .where(and(eq(runCaptures.id, row.id), eq(runCaptures.status, 'uploading'))).returning(captureViewColumns)
  if (storage === 'r2') {
    // The upload URL may still recreate its staging object until it expires.
    // Its eventual cleanup requires an object-storage lifecycle rule.
    await deleteCaptureObject(ready ? stagingKey : verifiedKey, 'committed upload')
  }
  if (ready) { taskActivityChanged(db, owner.runId); return captureView(ready) }
  const winner = await readyUpload()
  return winner ? captureView(winner) : { error: 'conflict', message: 'The upload already ended.' }
}

// --- Cloud computer recordings --------------------------------------------------

type FinishedRecording = { bytes: Uint8Array; durationMs: number; steps?: RecordingStep[] }

/** Serialize remote stop/process/discard across application instances. */
export async function withRecordingFinalization(row: Row, finalize: (current: Row) => Promise<CaptureView | CaptureError>): Promise<CaptureView | CaptureError> {
  const client = await pool.connect()
  try {
    // Pin all nested capture/account transactions to this same connection.
    // Five recordings must not exhaust a five-connection pool while each
    // waits for a second connection to save its own result.
    return await withDatabaseClient(client, () => db.transaction(tx => withDatabaseTransaction(tx, async () => {
      await client.query("SET LOCAL lock_timeout = '105s'")
      await client.query("SET LOCAL statement_timeout = '110s'")
      await client.query("SET LOCAL idle_in_transaction_session_timeout = '120s'")
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`capture-finalize:${row.id}`])
      const [current] = await db.select({
        ...getTableColumns(runCaptures),
        inlineContent: sql<Row['inlineContent']>`case when ${runCaptures.status} = 'recording' then ${runCaptures.inlineContent} end`,
      }).from(runCaptures).where(and(eq(runCaptures.id, row.id), eq(runCaptures.userId, row.userId))).limit(1)
      if (current?.status === 'ready') return captureView(current)
      if (!current || current.status !== 'recording') return { error: 'conflict' as const, message: 'The recording already ended.' }
      try { return await finalize(current) }
      catch {
        await failRecording(row.id, 'Recording not saved')
        return { error: 'unavailable' as const, message: 'Recording could not be saved.' }
      }
    })))
  } finally {
    // A failed lock acquisition never changes another finalizer's status.
    client.release()
  }
}

export async function finishRecording(row: Row, input: FinishedRecording, signal?: AbortSignal): Promise<CaptureView | CaptureError> {
  signal?.throwIfAborted()
  return withAccountWrite(row.userId, () => writableFinishRecording(row, input, signal))
}

async function writableFinishRecording(row: Row, input: FinishedRecording, signal?: AbortSignal): Promise<CaptureView | CaptureError> {
  signal?.throwIfAborted()
  const problem = captureProblem(input.bytes, 'video/mp4')
    ?? (!Number.isSafeInteger(input.durationMs) || input.durationMs <= 0 || input.durationMs > RECORDING_MAX_SECONDS * 1000 ? 'Invalid recording duration.' : null)
    ?? (input.steps && (input.steps.length > RECORDING_STEPS_MAX || input.steps.some(step => !recordingStep.safeParse(step).success || step.atMs > input.durationMs)) ? 'Invalid recording timeline.' : null)
  if (problem) { await failRecording(row.id, problem); return { error: 'invalid', message: problem } }
  // Concurrent finalizers cannot overwrite the winner's immutable file.
  const fileId = crypto.randomUUID()
  // An interrupted PUT may already have stored this unique object. Cleanup
  // gets its own short budget so failure can still commit before DB expiry.
  const cleanup = () => artifactStorage() === 'r2'
    ? deleteCaptureObject(storageKey(row, fileId, 'video/mp4'), 'recording orphan', AbortSignal.timeout(5_000))
    : Promise.resolve()
  let ready: CaptureView | null
  try {
    const file = await place(row, fileId, input.bytes, 'video/mp4', signal)
    ready = await db.transaction(async tx => {
      signal?.throwIfAborted()
      const [saved] = await tx.update(runCaptures).set({ status: 'ready', ...file, durationMs: input.durationMs, expiresAt: null, updatedAt: new Date() })
        .where(and(eq(runCaptures.id, row.id), eq(runCaptures.userId, row.userId), eq(runCaptures.status, 'recording'))).returning(captureViewColumns)
      if (!saved) return null
      if (input.steps !== undefined) {
        await tx.delete(runCaptureSteps).where(and(eq(runCaptureSteps.captureId, row.id), eq(runCaptureSteps.userId, row.userId)))
        if (input.steps.length) await tx.insert(runCaptureSteps).values(stepRows(row.id, row.userId, input.steps))
      }
      signal?.throwIfAborted()
      return captureView(saved)
    })
  } catch (error) {
    await cleanup()
    throw error
  }
  if (!ready) await cleanup()
  if (ready) taskActivityChanged(db, row.runId)
  return ready ?? { error: 'conflict', message: 'The recording already ended.' }
}

// --- Evidence reads -----------------------------------------------------------

/**
 * What a run produced, for the acceptance view: its ready captures and the
 * documents it handed over, oldest first. Null when the run is not the
 * person's own.
 */
export async function runEvidence(userId: string, runId: string) {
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
  const captures = await db.select(captureViewColumns).from(runCaptures)
    .where(and(eq(runCaptures.runId, runId), eq(runCaptures.userId, userId), eq(runCaptures.status, 'ready'))).orderBy(asc(runCaptures.createdAt))
  const documents = await runArtifactSubmissions(pool, userId, [runId])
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

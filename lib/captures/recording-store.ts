import 'server-only'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { RECORDING_MAX_SECONDS, cleanCaptureTitle } from '@mikka/protocol/capture'
import { db } from '@/lib/db'
import { runCaptureSteps, runCaptures } from '@/lib/db/schema'

/** The run a capture belongs to. Callers resolve it from a run token, a device or a binding, never from input. */
export interface CaptureOwner { userId: string; runId: string; issueId: string | null; botId: string | null }

/** Reserves the run's one recording slot; null when one is already going. */
export async function openRecording(owner: CaptureOwner, input: { title: string; display: number; stopsAt: Date }): Promise<{ id: string } | null> {
  const id = crypto.randomUUID()
  const inserted = await db.insert(runCaptures).values({
    id, userId: owner.userId, runId: owner.runId, issueId: owner.issueId, botId: owner.botId,
    kind: 'video', contentType: 'video/mp4', source: 'cloud_computer', status: 'recording',
    title: cleanCaptureTitle(input.title) || 'Recording', display: input.display, expiresAt: input.stopsAt,
  }).onConflictDoNothing().returning({ id: runCaptures.id })
  return inserted[0] ?? null
}

/** ffmpeg is up: the timeline starts here, not when the slot was reserved. */
export async function markRecordingStarted(id: string) {
  await db.update(runCaptures).set({ startedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(runCaptures.id, id), eq(runCaptures.status, 'recording'), isNull(runCaptures.startedAt)))
}

export const RECORDING_STEPS_MAX = 200

/**
 * A step on the run's recording in progress: its offset from the recording's
 * start and the agent's own description. Nothing is kept when no recording runs.
 */
export async function recordStep(owner: { userId: string; runId: string }, input: { label: string; source: 'action' | 'mark'; durationMs?: number }, now = Date.now()) {
  const row = await currentRecording(owner.runId)
  if (!row || row.userId !== owner.userId || !row.startedAt) return false
  const atMs = now - row.startedAt.getTime()
  if (atMs < 0 || (row.expiresAt && now > row.expiresAt.getTime())) return false
  const label = input.label.replace(/\s+/g, ' ').trim().slice(0, 200)
  if (!label) return false
  if (input.durationMs !== undefined && (input.source !== 'action' || !Number.isSafeInteger(input.durationMs) || input.durationMs < 0 || input.durationMs > RECORDING_MAX_SECONDS * 1000)) return false
  const durationMs = input.durationMs === undefined ? null : Math.min(input.durationMs, atMs)
  // One statement keeps the cap under concurrent steps.
  const inserted = await db.execute(sql`INSERT INTO run_capture_steps (id,"captureId","userId","atMs","durationMs",label,source)
    SELECT ${crypto.randomUUID()},${row.id},${owner.userId},${atMs},${durationMs},${label},${input.source}
    WHERE (SELECT count(*) FROM run_capture_steps WHERE "captureId"=${row.id}) < ${RECORDING_STEPS_MAX}
      AND EXISTS (SELECT 1 FROM run_captures WHERE id=${row.id} AND status='recording')`)
  return (inserted.rowCount ?? 0) > 0
}

/** A recording's timeline, in order. */
export async function recordingSteps(captureId: string) {
  return db.select({ atMs: runCaptureSteps.atMs, label: runCaptureSteps.label, source: runCaptureSteps.source, durationMs: runCaptureSteps.durationMs })
    .from(runCaptureSteps).where(eq(runCaptureSteps.captureId, captureId)).orderBy(asc(runCaptureSteps.atMs), asc(runCaptureSteps.createdAt))
}

/** The run's recording in progress, if any. */
export async function currentRecording(runId: string) {
  const [row] = await db.select().from(runCaptures).where(and(eq(runCaptures.runId, runId), eq(runCaptures.status, 'recording'))).limit(1)
  return row ?? null
}

export async function failRecording(id: string, error: string) {
  await db.update(runCaptures).set({ status: 'failed', error: error.slice(0, 500), updatedAt: new Date() })
    .where(and(eq(runCaptures.id, id), eq(runCaptures.status, 'recording')))
}

/** Ids of the run's recordings still going, for cleanup when the run ends. */
export async function runRecordings(runIds: readonly string[]) {
  if (!runIds.length) return []
  return db.select().from(runCaptures).where(and(inArray(runCaptures.runId, [...runIds]), eq(runCaptures.status, 'recording')))
}

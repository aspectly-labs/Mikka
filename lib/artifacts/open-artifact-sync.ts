import 'server-only'
import { and, eq, sql } from 'drizzle-orm'
import {
  isValidOpenArtifactExternalId,
  isWideArtifactType,
  type OpenArtifactBridgeRequest,
  type RichArtifactType,
} from '@mikka/protocol/open-artifact'
import { db } from '@/lib/db'
import { agentRuns, artifacts, type ArtifactKind } from '@/lib/db/schema'
import { cleanTitle } from './limits'
import { submissionWorkspace } from './access'
import { ActionFailureError } from '@/lib/action-error'
import { isOpenArtifactTypeEnabled } from './open-artifact-config'
import { taskActivityChanged } from '@/lib/factory/activity-live'
import { activeTaskWorkspaces, withTaskWorkspace } from '@/lib/task-workspace'
import { personalWorkspaceId } from '@/lib/coordinator/coordinator-bot'
import { recordCoordinatorEvent } from '@/lib/coordinator-event-store'
import { artifactSubmittedEvent } from '@/lib/coordinator-events'

type SyncInput = Extract<OpenArtifactBridgeRequest, { action: 'sync' }>
type SyncTx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type NotifyArtifactChanged = (executor: object, ownerId: string, artifactId: string, workspaceId?: string) => Promise<void>

type SyncBridgeResult =
  | {
      ok: true
      event: 'created' | 'updated' | 'deleted'
      artifactId: string | null
      workspaceId: string | null
      version: number | null
    }
  | { ok: false; status: 400 | 403 | 404; error: string }

/**
 * A `deleted` catalog sync applies only to the generation it names.
 * Exact version match refuses undo-then-edit (delete v3 vs live v5) and a
 * delayed delete of v3 after the same `externalId` was recreated at v1.
 * Unversioned deletes still apply, matching hosts that omit `version`.
 */
export function shouldApplyOpenArtifactDeletedSync(
  latestVersion: number,
  inputVersion: number | undefined,
): boolean {
  return inputVersion === undefined || inputVersion === latestVersion
}

function fallbackNativeKind(artifactType: RichArtifactType | undefined): ArtifactKind {
  return isWideArtifactType(artifactType) ? 'html' : 'markdown'
}

const syncArtifactColumns = {
  id: artifacts.id,
  userId: artifacts.userId,
  workspaceId: artifacts.workspaceId,
  title: artifacts.title,
  artifactType: artifacts.artifactType,
  latestVersion: artifacts.latestVersion,
  runId: artifacts.runId,
  issueId: artifacts.issueId,
}

async function syncDeletedOpenArtifact(
  subject: string,
  input: SyncInput,
  notifyArtifactChanged: NotifyArtifactChanged,
): Promise<SyncBridgeResult> {
  const [existing] = await db
    .select({
      id: artifacts.id,
      userId: artifacts.userId,
      workspaceId: artifacts.workspaceId,
      latestVersion: artifacts.latestVersion,
    })
    .from(artifacts)
    .where(and(eq(artifacts.engine, 'open_artifact'), eq(artifacts.externalId, input.externalId)))
    .limit(1)
  if (!existing) {
    return { ok: true, event: 'deleted', artifactId: null, workspaceId: null, version: null }
  }
  if (!existing.workspaceId || existing.userId !== subject) {
    return { ok: false, status: 403, error: 'artifactOwnershipMismatch' }
  }
  const active = await activeTaskWorkspaces(subject, existing.workspaceId)
  if (!active.some(w => w.id === existing.workspaceId)) {
    return { ok: false, status: 403, error: 'workspaceAccessDenied' }
  }
  const workspaceId = existing.workspaceId
  const deleted = await withTaskWorkspace({ id: subject }, workspaceId, () =>
    db.transaction(async tx => {
      await tx.execute(sql`select mikka_account_assert_writable(${subject})`)
      // Re-read and row-lock so a concurrent update cannot be wiped by a stale delete.
      const [locked] = await tx
        .select({
          id: artifacts.id,
          userId: artifacts.userId,
          workspaceId: artifacts.workspaceId,
          latestVersion: artifacts.latestVersion,
        })
        .from(artifacts)
        .where(and(eq(artifacts.engine, 'open_artifact'), eq(artifacts.externalId, input.externalId)))
        .for('update')
        .limit(1)
      if (!locked) return { mismatch: false as const, artifactId: null, version: null }
      if (locked.userId !== subject || locked.workspaceId !== workspaceId) {
        return { mismatch: true as const, artifactId: locked.id, version: locked.latestVersion }
      }
      if (!shouldApplyOpenArtifactDeletedSync(locked.latestVersion, input.version)) {
        return { mismatch: false as const, artifactId: locked.id, version: locked.latestVersion }
      }
      await tx
        .delete(artifacts)
        .where(and(eq(artifacts.id, locked.id), eq(artifacts.userId, subject)))
      await notifyArtifactChanged(tx, subject, locked.id, workspaceId)
      return { mismatch: false as const, artifactId: locked.id, version: locked.latestVersion }
    }),
  )
  if (deleted.mismatch) return { ok: false, status: 403, error: 'artifactOwnershipMismatch' }
  return {
    ok: true,
    event: 'deleted',
    artifactId: deleted.artifactId,
    workspaceId: deleted.artifactId ? workspaceId : null,
    version: deleted.version,
  }
}

async function resolveSyncWorkspace(
  subject: string,
  existingWorkspaceId: string | null,
  effectiveRunId: string | null,
  effectiveIssueId: string | null,
  input: SyncInput,
): Promise<{ ok: true; workspaceId: string } | { ok: false; status: 403; error: string }> {
  let workspaceId: string | null = existingWorkspaceId ?? input.workspaceId ?? null
  if (input.runId || input.issueId) {
    let validatedWorkspaceId: string
    try {
      validatedWorkspaceId = await submissionWorkspace({
        userId: subject,
        workspaceId: workspaceId ?? undefined,
        runId: effectiveRunId,
        issueId: effectiveIssueId,
      })
    } catch (error) {
      if (error instanceof ActionFailureError) {
        return { ok: false, status: 403, error: 'workspaceAccessDenied' }
      }
      throw error
    }
    if (workspaceId && validatedWorkspaceId !== workspaceId) {
      return { ok: false, status: 403, error: 'workspaceAccessDenied' }
    }
    workspaceId = validatedWorkspaceId
  }
  if (!workspaceId) workspaceId = await personalWorkspaceId(subject)
  const active = await activeTaskWorkspaces(subject, workspaceId)
  if (!active.some(w => w.id === workspaceId)) {
    return { ok: false, status: 403, error: 'workspaceAccessDenied' }
  }
  return { ok: true, workspaceId }
}

async function upsertLockedOpenArtifact(
  tx: SyncTx,
  subject: string,
  workspaceId: string,
  candidateType: RichArtifactType,
  effectiveRunId: string | null,
  effectiveIssueId: string | null,
  input: SyncInput,
  notifyArtifactChanged: NotifyArtifactChanged,
) {
  await tx.execute(sql`select mikka_account_assert_writable(${subject})`)
  // Re-read and row-lock inside the transaction so concurrent syncs never regress versions.
  const [locked] = await tx
    .select(syncArtifactColumns)
    .from(artifacts)
    .where(and(eq(artifacts.engine, 'open_artifact'), eq(artifacts.externalId, input.externalId)))
    .for('update')
    .limit(1)

  if (locked) {
    if (locked.userId !== subject || locked.workspaceId !== workspaceId) {
      return { ok: false as const, status: 403 as const, error: 'artifactOwnershipMismatch' }
    }
    // Ignore stale out-of-order sync events so older metadata/links never overwrite newer state.
    if (input.version !== undefined && input.version < locked.latestVersion) {
      return { ok: true as const, artifactId: locked.id, version: locked.latestVersion }
    }
    const artifactType: RichArtifactType = input.artifactType ?? locked.artifactType ?? 'docs'
    const title = cleanTitle(input.title ?? locked.title) || input.externalId.slice(0, 200)
    const nextVersion = Math.max(locked.latestVersion, input.version ?? locked.latestVersion)
    const resolvedRunId = effectiveRunId ?? locked.runId ?? null
    const resolvedIssueId = effectiveIssueId ?? locked.issueId ?? null
    await tx
      .update(artifacts)
      .set({
        title,
        artifactType,
        kind: fallbackNativeKind(artifactType),
        runId: resolvedRunId,
        issueId: resolvedIssueId,
        latestVersion: sql`GREATEST(${artifacts.latestVersion}, ${nextVersion})`,
        updatedAt: new Date(),
      })
      .where(and(eq(artifacts.id, locked.id), eq(artifacts.userId, subject)))
    await notifyArtifactChanged(tx, subject, locked.id)
    if (resolvedRunId) taskActivityChanged(tx, resolvedRunId)
    return { ok: true as const, artifactId: locked.id, version: nextVersion }
  }

  // Never resurrect a deleted artifact from an in-flight update event.
  if (input.event === 'updated') {
    return { ok: false as const, status: 404 as const, error: 'artifactNotFound' }
  }

  const artifactId = crypto.randomUUID()
  const version = input.version ?? 1
  const title = cleanTitle(input.title ?? input.externalId) || input.externalId.slice(0, 200)
  await tx.insert(artifacts).values({
    id: artifactId,
    userId: subject,
    workspaceId,
    kind: fallbackNativeKind(candidateType),
    engine: 'open_artifact',
    externalId: input.externalId,
    artifactType: candidateType,
    title,
    runId: effectiveRunId,
    issueId: effectiveIssueId,
    latestVersion: version,
  })
  if (effectiveRunId) {
    const [run] = await tx
      .select({ botId: agentRuns.botId })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, effectiveRunId), eq(agentRuns.userId, subject)))
      .limit(1)
    await recordCoordinatorEvent(
      tx,
      artifactSubmittedEvent(
        {
          userId: subject,
          botId: run?.botId ?? null,
          runId: effectiveRunId,
          issueId: effectiveIssueId,
          authorName: 'Open Artifact',
        },
        { artifactId, version, title, kind: candidateType },
      ),
    )
    taskActivityChanged(tx, effectiveRunId)
  }
  await notifyArtifactChanged(tx, subject, artifactId)
  return { ok: true as const, artifactId, version }
}

export async function runOpenArtifactCatalogSync(
  input: SyncInput,
  notifyArtifactChanged: NotifyArtifactChanged,
): Promise<SyncBridgeResult> {
  const subject = input.subject.trim()
  if (!subject || !isValidOpenArtifactExternalId(input.externalId)) {
    return { ok: false, status: 400, error: 'invalidSyncPayload' }
  }
  if (input.event === 'deleted') return syncDeletedOpenArtifact(subject, input, notifyArtifactChanged)

  const [existing] = await db
    .select(syncArtifactColumns)
    .from(artifacts)
    .where(and(eq(artifacts.engine, 'open_artifact'), eq(artifacts.externalId, input.externalId)))
    .limit(1)
  if (existing && existing.userId !== subject) {
    return { ok: false, status: 403, error: 'artifactOwnershipMismatch' }
  }

  const candidateType: RichArtifactType = input.artifactType ?? existing?.artifactType ?? 'docs'
  if (!existing && input.event === 'updated') {
    return { ok: false, status: 404, error: 'artifactNotFound' }
  }
  if (!existing && !isOpenArtifactTypeEnabled(candidateType)) {
    return { ok: false, status: 403, error: 'artifactTypeDisabled' }
  }

  const effectiveRunId = input.runId ?? existing?.runId ?? null
  let effectiveIssueId = input.issueId ?? existing?.issueId ?? null
  if (effectiveRunId && !effectiveIssueId) {
    const [runRow] = await db
      .select({ issueId: agentRuns.issueId })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, effectiveRunId), eq(agentRuns.userId, subject)))
      .limit(1)
    if (runRow?.issueId) effectiveIssueId = runRow.issueId
  }

  const resolvedWorkspace = await resolveSyncWorkspace(
    subject,
    existing?.workspaceId ?? null,
    effectiveRunId,
    effectiveIssueId,
    input,
  )
  if (!resolvedWorkspace.ok) return resolvedWorkspace
  const { workspaceId } = resolvedWorkspace

  const result = await withTaskWorkspace({ id: subject }, workspaceId, () =>
    db.transaction(tx =>
      upsertLockedOpenArtifact(tx, subject, workspaceId, candidateType, effectiveRunId, effectiveIssueId, input, notifyArtifactChanged),
    ),
  )
  if (!result.ok) return result
  return {
    ok: true,
    event: input.event,
    artifactId: result.artifactId,
    workspaceId,
    version: result.version,
  }
}

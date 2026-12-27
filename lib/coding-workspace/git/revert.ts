import 'server-only'
import { CodingWorkspaceError, type WorkspaceReadRequest } from '@mikka/protocol/coding-workspace'
import {
  WORKSPACE_GIT_OPERATION_TTL_MS, WorkspaceGitError,
  type GitRevertApplied, type GitRevertFile, type GitRevertPreviewInternal, type GitRevertTarget, type GitUndone, type WorkspaceGitRevertApplyRequest,
} from '@mikka/protocol/coding-workspace-git'
import type { DiffFileMetadata } from '@mikka/protocol/coding-workspace-review'
import { secretMaskerFor } from '../../secrets/runtime'
import { runChanged } from '../../live/panels'
import { requestWorkspaceRead } from '../requests'
import { resolveReviewScope, withReviewTransaction, type ReviewActor } from '../diff/authority'
import { readDiffSnapshot, readSnapshotFileMetadata } from '../diff/store'
import { gitDigest } from './evidence'
import {
  claimUndo, finishUndo, insertPreview, latestUndoable,
  releaseUndoClaim, type GitOperationRow,
} from './ops'
import { applyGitPreview, type GitDependencies } from './service'
import { undoCaptureFile } from './undo'

export type { GitDependencies } from './service'

function requestFile(file: DiffFileMetadata): GitRevertFile | null {
  if (file.previousPath !== null || !['added', 'modified', 'deleted'].includes(file.status) || file.github
    || file.unavailableReason || (file.rawBlob !== undefined && file.rawSize === undefined)
    || !['100644', '100755'].includes(file.oldMode ?? '100644')
    || !['100644', '100755'].includes(file.newMode ?? '100644')) return null
  return { path: file.path, previousPath: null, status: file.status as GitRevertFile['status'],
    oldBlob: file.oldBlob, newBlob: file.newBlob, oldMode: file.oldMode as GitRevertFile['oldMode'],
    newMode: file.newMode as GitRevertFile['newMode'], oldSize: file.oldSize ?? null, newSize: file.newSize ?? null,
    binary: file.binary, fileVersion: file.fileVersion,
    ...(file.rawBlob && file.rawSize !== undefined ? { rawBlob: file.rawBlob, rawSize: file.rawSize } : {}) }
}

/** Preview is a read plus a durable confirmation token. It is bound to the
 * exact retained snapshot the person reviewed and the exact current fences. */
export async function previewRevert(dependencies: GitDependencies, actor: ReviewActor, runId: string, repoId: string,
  input: { operationId: string; snapshotId: string; path: string; target: GitRevertTarget }, signal?: AbortSignal): Promise<GitRevertPreviewInternal> {
  const scope = await resolveReviewScope(dependencies.database, dependencies.membership, actor, runId, repoId)
  const snapshot = await readDiffSnapshot(dependencies.database, scope, input.snapshotId)
  if (snapshot.revision.source !== 'working' || !snapshot.revision.baseSha || !snapshot.revision.headSha)
    throw new WorkspaceGitError('workspace_git_revert_unsupported')
  const file = requestFile(await readSnapshotFileMetadata(dependencies.database, scope, snapshot, input.path))
  if (!file) throw new WorkspaceGitError('workspace_git_revert_unsupported')
  if (input.target.kind === 'hunks' && (file.status !== 'modified' || file.binary || file.rawBlob !== undefined))
    throw new WorkspaceGitError('workspace_git_revert_unsupported')
  const request: WorkspaceReadRequest = { kind: 'git_revert_preview', operationId: input.operationId,
    revision: snapshot.revision, file, target: input.target }
  const result = await requestWorkspaceRead(dependencies.database, dependencies.membership, actor, runId, repoId, request, signal)
  if (!result.ok) throw new CodingWorkspaceError(result.code)
  const preview = result as GitRevertPreviewInternal
  const fingerprint = gitDigest(JSON.stringify([runId, repoId, input.operationId, input.snapshotId, input.path,
    input.target.kind, input.target.kind === 'hunks' ? [...input.target.fingerprints].sort() : null]))
  await withReviewTransaction(dependencies.database, dependencies.membership, actor, runId, repoId, async client => {
    await insertPreview(client, { operationId: input.operationId, runId, repoId, ownerId: actor.userId, workspaceId: actor.workspaceId,
      kind: 'revert', requestFingerprint: fingerprint, previewVersion: preview.previewVersion, checkpointId: null,
      revision: snapshot.revision, files: [file], expected: preview.before,
      payload: { revision: snapshot.revision, file, target: input.target, expected: preview.before, after: preview.after,
        contentBase64: preview.afterContentBase64 ?? null },
      expiresAt: new Date(Date.now() + WORKSPACE_GIT_OPERATION_TTL_MS) })
  }, { historical: true, signal })
  return preview
}

/** The device re-derives HEAD and every content fence. A changed worktree or
 * HEAD returns 409 and the Agent/User bytes stay untouched. */
export async function applyRevert(dependencies: GitDependencies, actor: ReviewActor, runId: string, repoId: string,
  input: { operationId: string }, signal?: AbortSignal): Promise<GitRevertApplied> {
  return applyGitPreview(dependencies, actor, runId, repoId, input.operationId, 'revert', signal, async (row, previewVersion) => {
    const payload = row.payload as Pick<WorkspaceGitRevertApplyRequest, 'revision' | 'file' | 'target' | 'expected' | 'after'>
      & { contentBase64: string | null }
    return { kind: 'git_revert_apply', operationId: input.operationId, previewVersion,
      revision: payload.revision, file: payload.file, target: payload.target, expected: payload.expected, after: payload.after,
      ...(payload.contentBase64 ? { contentBase64: payload.contentBase64 } : {}) }
  })
}

/** At most the most recent applied operation is undoable, for 24 hours, and
 * only while its masked capture still matches the current secret policy. */
export async function undoLastOperation(dependencies: GitDependencies, actor: ReviewActor, runId: string, repoId: string,
  input: { operationId: string; undoOf: string }, signal?: AbortSignal): Promise<GitUndone> {
  const claimed = await withReviewTransaction(dependencies.database, dependencies.membership, actor, runId, repoId, async client => {
    const candidate = await latestUndoable(client, actor.userId, runId, repoId, input.undoOf)
    if (!candidate) throw new WorkspaceGitError('workspace_git_undo_unavailable')
    if (candidate.state === 'undone') {
      const receipt = candidate.undoReceipt
      if (!receipt || typeof receipt !== 'object') throw new WorkspaceGitError('workspace_git_undo_unavailable')
      return { kind: 'finished' as const, receipt: receipt as GitUndone }
    }
    return claimUndo(client, actor.userId, input.undoOf)
  }, { historical: true, signal })
  if (claimed.kind === 'finished') return 'receipt' in claimed ? claimed.receipt : finishedUndo(claimed.row)
  const row = claimed.row
  try {
    const receipt = row.receipt as { headSha?: unknown } | null
    if (!row.undoFiles?.length || typeof receipt?.headSha !== 'string') throw new WorkspaceGitError('workspace_git_undo_unavailable')
    const mask = await secretMaskerFor({ workspaceId: actor.workspaceId, ownerId: actor.userId })
    const files = row.undoFiles.map(file => undoCaptureFile(file, mask))
    const request: WorkspaceReadRequest = { mode: 'files', kind: 'git_undo', operationId: input.operationId,
      undoOf: input.undoOf, expected: { headSha: receipt.headSha }, files: { files } }
    const result = await requestWorkspaceRead(dependencies.database, dependencies.membership, actor, runId, repoId, request, signal,
      { ttlMs: 60_000 })
    if (!result.ok) throw new CodingWorkspaceError(result.code)
    const undone = result as GitUndone
    return await withReviewTransaction(dependencies.database, dependencies.membership, actor, runId, repoId, async client => {
      await finishUndo(client, actor.userId, input.undoOf, undone)
      await runChanged(client, runId)
      return undone
    }, { historical: true, signal })
  } catch (error) {
    await releaseUndoClaim(dependencies.database, actor.userId, input.undoOf)
    throw error
  }
}

function finishedUndo(row: GitOperationRow): GitUndone {
  const receipt = row.undoReceipt
  if (!receipt || typeof receipt !== 'object') throw new WorkspaceGitError('workspace_git_undo_unavailable')
  return receipt as GitUndone
}

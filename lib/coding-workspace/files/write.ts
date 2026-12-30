import 'server-only'
import type { Pool } from 'pg'
import {
  CodingWorkspaceError, workspaceFileSaveRequest, workspaceFileRenameRequest, workspaceFileDeleteRequest,
  type WorkspaceFileWriteResult,
} from '@mikka/protocol/coding-workspace'
import { WORKSPACE_GIT_OPERATION_TTL_MS, WorkspaceGitError } from '@mikka/protocol/coding-workspace-git'
import { requestWorkspaceMutation } from '../requests'
import type { ReviewActor } from '../diff/authority'
import { gitDigest } from '../git/evidence'
import { claimOperation, insertPreview, type GitOperationRow, type WorkspaceMutation } from '../git/ops'

export type FileWriteDependencies = { database: Pool; membership: Pool }
export type FileWriteInput =
  | { kind: 'save'; operationId: string; path: string; expected: unknown; encoding: 'utf8' | 'base64'; content: string; executable?: boolean }
  | { kind: 'rename'; operationId: string; path: string; newPath: string; expected: unknown }
  | { kind: 'delete'; operationId: string; path: string; expected: unknown }

function requestFor(input: FileWriteInput): WorkspaceMutation {
  if (input.kind === 'save') return workspaceFileSaveRequest.parse({ kind: 'file_save', operationId: input.operationId,
    path: input.path, expected: input.expected, encoding: input.encoding, content: input.content, executable: input.executable ?? false })
  if (input.kind === 'rename') return workspaceFileRenameRequest.parse({ kind: 'file_rename', operationId: input.operationId,
    path: input.path, newPath: input.newPath, expected: input.expected })
  return workspaceFileDeleteRequest.parse({ kind: 'file_delete', operationId: input.operationId, path: input.path, expected: input.expected })
}

function fingerprint(runId: string, repoId: string, input: FileWriteInput) {
  return gitDigest(JSON.stringify([runId, repoId, input.kind, input.operationId, input.path,
    input.kind === 'rename' ? input.newPath : null, input.expected, input.kind === 'save' ? [input.encoding, input.content, input.executable ?? false] : null]))
}

function finished(row: GitOperationRow) {
  const receipt = row.receipt
  if (!receipt || typeof receipt !== 'object') throw new WorkspaceGitError('workspace_git_operation_conflict')
  return { ...(receipt as WorkspaceFileWriteResult), undoAvailable: row.undoAvailable }
}

/** One-shot CAS write: the operation row is the audit record and the idempotent
 * replay anchor. A retry with the same id replays the stored payload — never a
 * second intent with a different body. */
export async function writeRunFile(dependencies: FileWriteDependencies, actor: ReviewActor, runId: string, repoId: string,
  input: FileWriteInput, signal?: AbortSignal): Promise<WorkspaceFileWriteResult & { undoAvailable?: boolean }> {
  const request = requestFor(input)
  const operationKind = input.kind === 'save' ? 'save' : input.kind === 'rename' ? 'rename' : 'delete'
  const digest = fingerprint(runId, repoId, input)
  const result = await requestWorkspaceMutation(dependencies.database, dependencies.membership, actor, runId, repoId, signal, async client => {
    await insertPreview(client, { operationId: input.operationId, runId, repoId, ownerId: actor.userId, workspaceId: actor.workspaceId,
      kind: operationKind, requestFingerprint: digest, previewVersion: digest, checkpointId: null,
      revision: { source: 'working' }, files: [{ path: input.path, ...(input.kind === 'rename' ? { newPath: input.newPath } : {}) }],
      expected: input.expected, payload: request, expiresAt: new Date(Date.now() + WORKSPACE_GIT_OPERATION_TTL_MS) })
    const claimed = await claimOperation(client, actor, runId, repoId, input.operationId)
    const { row } = claimed
    if (row.kind !== operationKind) throw new WorkspaceGitError('workspace_git_operation_conflict')
    if (claimed.kind === 'finished') {
      if (row.state !== 'applied') throw new WorkspaceGitError('workspace_git_operation_conflict')
      return { result: finished(row) }
    }
    // insertPreview proved this exact body against the durable operation ID.
    return { request }
  })
  if (!result.ok) throw new CodingWorkspaceError(result.code)
  return result as WorkspaceFileWriteResult & { undoAvailable?: boolean }
}

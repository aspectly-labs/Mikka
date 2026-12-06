/**
 * Environment revision snapshot in-place refresh pure contract
 * (#4072, #4066, ADR 2026-12-06-1325-product-architecture-subtraction.md).
 *
 * Key invariants:
 * - `Thread.environmentId` is strictly immutable once created (`null` stays `null`;
 *   `envA` stays `envA`). Switching to another Environment always fails closed.
 * - An Environment-bound Thread MAY refresh its Environment snapshot in-place to a
 *   newer monotonic `revision` of the EXACT SAME `environmentId` in the SAME workspace
 *   for its NEXT admitted run (an already-running execution keeps its frozen snapshot
 *   with zero mid-run drift).
 * - Stale/downgrade revisions (`nextRevision < currentRevision`), archived Environments,
 *   and cross-workspace snapshots fail closed.
 */

export type EnvironmentRevisionErrorCode =
  | 'thread_environment_immutable'
  | 'cross_workspace_environment_forbidden'
  | 'environment_archived_cannot_refresh'
  | 'stale_environment_revision'
  | 'invalid_environment_revision'

export class EnvironmentRevisionError extends Error {
  readonly code: EnvironmentRevisionErrorCode
  constructor(code: EnvironmentRevisionErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'EnvironmentRevisionError'
    this.code = code
  }
}

export interface PinnedThreadEnvironment {
  threadId: string
  workspaceId: string
  /** Immutable for the life of the Thread (`null` for non-repo work). */
  environmentId: string | null
  /** Last snapshot revision frozen for this Thread (`null` when `environmentId === null`). */
  revision: number | null
  /** Preserved across in-place revision refreshes. */
  chosen: boolean
}

export interface EnvironmentRevisionCandidate {
  workspaceId: string
  environmentId: string
  revision: number
  archivedAt: string | null
  configDigest: string
}

export interface EnvironmentRevisionRefreshResult {
  threadId: string
  workspaceId: string
  environmentId: string | null
  previousRevision: number | null
  nextRevision: number | null
  refreshed: boolean
  chosen: boolean
  /** Already-running executions never drift; refreshed revision takes effect on the next run. */
  appliesToNextRunOnly: true
  configDigest: string | null
}

function assertPositiveRevision(revision: number): void {
  if (!Number.isInteger(revision) || revision < 1) {
    throw new EnvironmentRevisionError('invalid_environment_revision')
  }
}

/**
 * Evaluates whether a Thread's pinned Environment snapshot may refresh in-place to `candidate`.
 * Passing `candidate = null` is valid ONLY when the Thread has `environmentId === null`.
 */
export function evaluateEnvironmentRevisionRefresh(
  pinned: PinnedThreadEnvironment,
  candidate: EnvironmentRevisionCandidate | null,
): EnvironmentRevisionRefreshResult {
  if (pinned.environmentId === null) {
    if (candidate !== null) {
      throw new EnvironmentRevisionError('thread_environment_immutable')
    }
    return {
      threadId: pinned.threadId,
      workspaceId: pinned.workspaceId,
      environmentId: null,
      previousRevision: null,
      nextRevision: null,
      refreshed: false,
      chosen: pinned.chosen,
      appliesToNextRunOnly: true,
      configDigest: null,
    }
  }

  if (candidate === null || candidate.environmentId !== pinned.environmentId) {
    throw new EnvironmentRevisionError('thread_environment_immutable')
  }
  if (candidate.workspaceId !== pinned.workspaceId) {
    throw new EnvironmentRevisionError('cross_workspace_environment_forbidden')
  }
  if (candidate.archivedAt !== null) {
    throw new EnvironmentRevisionError('environment_archived_cannot_refresh')
  }

  assertPositiveRevision(candidate.revision)
  if (pinned.revision !== null) {
    assertPositiveRevision(pinned.revision)
    if (candidate.revision < pinned.revision) {
      throw new EnvironmentRevisionError('stale_environment_revision')
    }
  }

  const refreshed = pinned.revision === null || candidate.revision > pinned.revision
  return {
    threadId: pinned.threadId,
    workspaceId: pinned.workspaceId,
    environmentId: pinned.environmentId,
    previousRevision: pinned.revision,
    nextRevision: candidate.revision,
    refreshed,
    chosen: pinned.chosen,
    appliesToNextRunOnly: true,
    configDigest: candidate.configDigest,
  }
}

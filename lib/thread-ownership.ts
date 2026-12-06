import { z } from 'zod'
import type { ThreadMachine } from './thread-machine'

const uuidSchema = z.uuid().transform(value => value.toLowerCase())

/**
 * Canonical Thread-first ownership key (#4072 / #4066).
 *
 * `threadId` is the primary owner identity (equal to `rootRunId` during the
 * incremental migration). `issueId` is strictly optional link metadata and is
 * never required to resolve a Thread's Machine, Artifacts, or PR Publications.
 */
export type ThreadOwnershipKey = {
  threadId: string
  runIds: readonly string[]
  issueId: string | null
  hasTask: boolean
  resolutionSource: 'thread_id' | 'run_chain_fallback'
}

export type ThreadRunScopeInput = {
  threadId?: string | null
  rootRunId?: string | null
  runIds?: readonly string[]
  issueId?: string | null
}

/**
 * Resolve the canonical Thread ownership scope, preferring explicit `threadId`,
 * falling back to `rootRunId` or the oldest run in `runIds` for read-only
 * backward compatibility with legacy callers. Fails closed (`null`) when no
 * valid UUID owner identity is present.
 */
export function resolveThreadRunScope(input: ThreadRunScopeInput): ThreadOwnershipKey | null {
  const explicitThread = input.threadId ? uuidSchema.safeParse(input.threadId) : null
  const legacyRoot = input.rootRunId ? uuidSchema.safeParse(input.rootRunId) : null
  const normalizedRuns: string[] = []
  const seen = new Set<string>()
  for (const candidate of input.runIds ?? []) {
    const parsed = uuidSchema.safeParse(candidate)
    if (!parsed.success || seen.has(parsed.data)) continue
    seen.add(parsed.data)
    normalizedRuns.push(parsed.data)
  }

  let threadId: string | null = null
  let resolutionSource: 'thread_id' | 'run_chain_fallback' = 'thread_id'
  if (explicitThread?.success) {
    threadId = explicitThread.data
    resolutionSource = 'thread_id'
  } else if (legacyRoot?.success) {
    threadId = legacyRoot.data
    resolutionSource = 'run_chain_fallback'
  } else if (normalizedRuns.length > 0) {
    threadId = normalizedRuns[0]!
    resolutionSource = 'run_chain_fallback'
  }

  if (!threadId) return null
  const runIds = seen.has(threadId) ? normalizedRuns : [threadId, ...normalizedRuns]
  const parsedIssue = input.issueId ? uuidSchema.safeParse(input.issueId) : null
  const issueId = parsedIssue?.success ? parsedIssue.data : null

  return {
    threadId,
    runIds,
    issueId,
    hasTask: issueId !== null,
    resolutionSource,
  }
}

export type ThreadMachineBindingRecord = {
  threadId?: string | null
  runId: string
  machine: ThreadMachine
  updatedAt?: string | Date | null
}

export type ThreadMachineOwnership = {
  ownerKind: 'thread'
  threadId: string
  activeMachine: ThreadMachine | null
  activeRunId: string | null
  migratedFromRunIds: readonly string[]
  resolutionSource: 'thread_id' | 'run_chain_fallback' | 'none'
  taskDependent: false
}

/**
 * Resolve Machine ownership for a Thread without any `issueId` dependency.
 *
 * Prefers direct `threadId`-keyed bindings first (newest by run order or
 * `updatedAt`), then falls back to legacy `runId`-keyed bindings across the
 * Thread's runs (newest first) so migrating between local/cloud/remote machines
 * keeps the same `threadId` while recording which run used which machine.
 */
export function resolveThreadMachineOwnership(
  scope: ThreadOwnershipKey,
  records: readonly ThreadMachineBindingRecord[],
): ThreadMachineOwnership {
  const runOrder = new Map<string, number>(scope.runIds.map((id, idx) => [id, idx]))
  const ownedByThreadId: ThreadMachineBindingRecord[] = []
  const ownedByRunId: ThreadMachineBindingRecord[] = []

  for (const record of records) {
    const parsedRun = uuidSchema.safeParse(record.runId)
    if (!parsedRun.success) continue
    const normalizedRunId = parsedRun.data
    const parsedThread = record.threadId ? uuidSchema.safeParse(record.threadId) : null
    if (parsedThread?.success && parsedThread.data === scope.threadId) {
      ownedByThreadId.push({ ...record, threadId: parsedThread.data, runId: normalizedRunId })
    } else if (runOrder.has(normalizedRunId)) {
      ownedByRunId.push({ ...record, threadId: null, runId: normalizedRunId })
    }
  }

  const sortNewestFirst = (items: readonly ThreadMachineBindingRecord[]) =>
    [...items].sort((left, right) => {
      const rightOrder = runOrder.get(right.runId) ?? -1
      const leftOrder = runOrder.get(left.runId) ?? -1
      if (rightOrder !== leftOrder) return rightOrder - leftOrder
      const rightTs = right.updatedAt ? new Date(right.updatedAt).getTime() : 0
      const leftTs = left.updatedAt ? new Date(left.updatedAt).getTime() : 0
      return rightTs - leftTs
    })

  const directSorted = sortNewestFirst(ownedByThreadId)
  const fallbackSorted = sortNewestFirst(ownedByRunId)

  const selected = directSorted[0] ?? fallbackSorted[0] ?? null
  const resolutionSource: ThreadMachineOwnership['resolutionSource'] = directSorted[0]
    ? 'thread_id'
    : fallbackSorted[0]
      ? 'run_chain_fallback'
      : 'none'

  const allDistinctRuns = new Set<string>([...directSorted, ...fallbackSorted].map(item => item.runId))
  const migratedFromRunIds = selected
    ? scope.runIds.filter(id => id !== selected.runId && allDistinctRuns.has(id))
    : []

  return {
    ownerKind: 'thread',
    threadId: scope.threadId,
    activeMachine: selected?.machine ?? null,
    activeRunId: selected?.runId ?? null,
    migratedFromRunIds,
    resolutionSource,
    taskDependent: false,
  }
}

export type ThreadResourceLifecycleEvent =
  | 'task_detached'
  | 'task_archived'
  | 'task_deleted'
  | 'thread_archived'
  | 'thread_deleted'

export type ThreadResourceCleanupDecision = {
  deleteMachine: boolean
  deleteArtifacts: boolean
  deletePublications: boolean
  preserveThread: boolean
  reason: 'task_lifecycle_decoupled' | 'thread_archive_preserves_resources' | 'thread_owner_deleted'
}

/**
 * Canonical cleanup boundary for Thread-owned Machine, Artifact, and PR
 * Publication resources (#4072 / ADR 2026-12-06-1325):
 *
 * - Detaching, archiving, or deleting a Task NEVER deletes a Thread or its
 *   Machine/Artifacts/Publications.
 * - Archiving a Thread preserves recoverable resources.
 * - Only deleting the owning Thread authorizes cleanup of its resources.
 */
export function evaluateThreadResourceCleanup(event: ThreadResourceLifecycleEvent): ThreadResourceCleanupDecision {
  switch (event) {
    case 'task_detached':
    case 'task_archived':
    case 'task_deleted':
      return {
        deleteMachine: false,
        deleteArtifacts: false,
        deletePublications: false,
        preserveThread: true,
        reason: 'task_lifecycle_decoupled',
      }
    case 'thread_archived':
      return {
        deleteMachine: false,
        deleteArtifacts: false,
        deletePublications: false,
        preserveThread: true,
        reason: 'thread_archive_preserves_resources',
      }
    case 'thread_deleted':
      return {
        deleteMachine: true,
        deleteArtifacts: true,
        deletePublications: true,
        preserveThread: false,
        reason: 'thread_owner_deleted',
      }
  }
}

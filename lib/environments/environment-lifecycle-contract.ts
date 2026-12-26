/**
 * Environment lifecycle & pre-delete reference protection pure contract
 * (#4072, #4066, ADR 2026-12-06-1325-product-architecture-subtraction.md,
 * ADR 2026-11-19-2100-environment-not-project.md).
 *
 * Key invariants:
 * - Default Environment (`isDefault: true`) cannot be renamed, archived, or deleted.
 * - Deleting an Environment fails closed whenever any active Bot, non-archived Thread,
 *   or active Automation still references it.
 * - Safe archiving marks an Environment read-only for new Bots/Threads while preserving
 *   all existing bound Bots, Threads, and per-run configuration snapshots (zero cascade deletes).
 * - Legacy `Project` fields (`projectId`, `projectIds`, `projectName`, `defaultProjectId`, `project`)
 *   are strictly forbidden on Environment lifecycle payloads.
 */

export const LEGACY_PROJECT_FIELDS = [
  'project',
  'projectId',
  'projectIds',
  'projectName',
  'defaultProjectId',
] as const

export type EnvironmentLifecycleErrorCode =
  | 'default_environment_cannot_be_renamed'
  | 'default_environment_cannot_be_archived'
  | 'default_environment_cannot_be_deleted'
  | 'environment_already_archived'
  | 'environment_not_archived'
  | 'environment_has_active_bots'
  | 'environment_has_active_threads'
  | 'environment_has_active_automations'
  | 'cross_workspace_reference_forbidden'
  | 'legacy_project_field_forbidden'

export class EnvironmentLifecycleError extends Error {
  readonly code: EnvironmentLifecycleErrorCode
  readonly blockingIds: readonly string[]
  constructor(code: EnvironmentLifecycleErrorCode, blockingIds: readonly string[] = [], message?: string) {
    super(message ?? code)
    this.name = 'EnvironmentLifecycleError'
    this.code = code
    this.blockingIds = blockingIds
  }
}

export interface EnvironmentLifecycleSubject {
  id: string
  workspaceId: string
  name: string
  scope: 'workspace' | 'personal'
  isDefault: boolean
  archivedAt: string | null
}

export interface EnvironmentReferenceSnapshot {
  bots: readonly { id: string; workspaceId: string; archivedAt: string | null }[]
  threads: readonly { id: string; workspaceId: string; archivedAt: string | null }[]
  automations: readonly { id: string; workspaceId: string; enabled: boolean }[]
}

export interface EnvironmentArchivePlan {
  environmentId: string
  workspaceId: string
  action: 'archive' | 'restore'
  nextArchived: boolean
  allowsNewBindings: boolean
  preservedBotCount: number
  preservedThreadCount: number
  cascadeDeletedBots: 0
  cascadeDeletedThreads: 0
}

export interface EnvironmentDeletionPlan {
  environmentId: string
  workspaceId: string
  canDelete: true
  preservedArchivedThreadIds: string[]
  cascadeDeletedBots: 0
  cascadeDeletedThreads: 0
}

/**
 * Rejects any Environment payload attempting to reintroduce retired `Project` fields.
 */
export function assertNoLegacyProjectFields(payload: Record<string, unknown>): void {
  for (const field of LEGACY_PROJECT_FIELDS) {
    if (field in payload && payload[field] !== undefined) {
      throw new EnvironmentLifecycleError('legacy_project_field_forbidden', [field])
    }
  }
}

/**
 * Prevents renaming the workspace Default Environment (ADR 2026-11-19-2100).
 */
export function assertEnvironmentRenameAllowed(
  env: Pick<EnvironmentLifecycleSubject, 'isDefault' | 'name'>,
  nextName: string,
): void {
  if (env.isDefault && nextName.trim() !== env.name) {
    throw new EnvironmentLifecycleError('default_environment_cannot_be_renamed')
  }
}

function assertSameWorkspaceReferences(
  workspaceId: string,
  refs: EnvironmentReferenceSnapshot,
): void {
  for (const bot of refs.bots) {
    if (bot.workspaceId !== workspaceId) {
      throw new EnvironmentLifecycleError('cross_workspace_reference_forbidden', [bot.id])
    }
  }
  for (const thread of refs.threads) {
    if (thread.workspaceId !== workspaceId) {
      throw new EnvironmentLifecycleError('cross_workspace_reference_forbidden', [thread.id])
    }
  }
  for (const automation of refs.automations) {
    if (automation.workspaceId !== workspaceId) {
      throw new EnvironmentLifecycleError('cross_workspace_reference_forbidden', [automation.id])
    }
  }
}

/**
 * Evaluates archiving or restoring an Environment. Archiving never deletes or mutates
 * existing bound Bots or Threads; it only stops new bindings until restored.
 */
export function evaluateEnvironmentArchivePlan(
  env: EnvironmentLifecycleSubject,
  action: 'archive' | 'restore',
  refs: EnvironmentReferenceSnapshot,
): EnvironmentArchivePlan {
  assertSameWorkspaceReferences(env.workspaceId, refs)

  if (env.isDefault) {
    throw new EnvironmentLifecycleError('default_environment_cannot_be_archived')
  }
  if (action === 'archive' && env.archivedAt !== null) {
    throw new EnvironmentLifecycleError('environment_already_archived')
  }
  if (action === 'restore' && env.archivedAt === null) {
    throw new EnvironmentLifecycleError('environment_not_archived')
  }

  return {
    environmentId: env.id,
    workspaceId: env.workspaceId,
    action,
    nextArchived: action === 'archive',
    allowsNewBindings: action === 'restore',
    preservedBotCount: refs.bots.length,
    preservedThreadCount: refs.threads.length,
    cascadeDeletedBots: 0,
    cascadeDeletedThreads: 0,
  }
}

/**
 * Fail-closed pre-delete reference guard: blocks deleting an Environment whenever
 * any active Bot, non-archived Thread, or enabled Automation still references it.
 */
export function evaluateEnvironmentDeletionPlan(
  env: EnvironmentLifecycleSubject,
  refs: EnvironmentReferenceSnapshot,
): EnvironmentDeletionPlan {
  assertSameWorkspaceReferences(env.workspaceId, refs)

  if (env.isDefault) {
    throw new EnvironmentLifecycleError('default_environment_cannot_be_deleted')
  }

  const activeBots = refs.bots
    .filter(bot => bot.archivedAt === null)
    .map(bot => bot.id)
    .sort((a, b) => a.localeCompare(b, 'en'))
  if (activeBots.length > 0) {
    throw new EnvironmentLifecycleError('environment_has_active_bots', activeBots)
  }

  const activeThreads = refs.threads
    .filter(thread => thread.archivedAt === null)
    .map(thread => thread.id)
    .sort((a, b) => a.localeCompare(b, 'en'))
  if (activeThreads.length > 0) {
    throw new EnvironmentLifecycleError('environment_has_active_threads', activeThreads)
  }

  const activeAutomations = refs.automations
    .filter(automation => automation.enabled)
    .map(automation => automation.id)
    .sort((a, b) => a.localeCompare(b, 'en'))
  if (activeAutomations.length > 0) {
    throw new EnvironmentLifecycleError('environment_has_active_automations', activeAutomations)
  }

  const preservedArchivedThreadIds = refs.threads
    .filter(thread => thread.archivedAt !== null)
    .map(thread => thread.id)
    .sort((a, b) => a.localeCompare(b, 'en'))

  return {
    environmentId: env.id,
    workspaceId: env.workspaceId,
    canDelete: true,
    preservedArchivedThreadIds,
    cascadeDeletedBots: 0,
    cascadeDeletedThreads: 0,
  }
}

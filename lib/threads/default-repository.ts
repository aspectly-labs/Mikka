import 'server-only'
import { and, eq, isNull, or } from 'drizzle-orm'
import { ActionFailureError } from '../action-error'
import { workspaceEnvironments } from '../db/workspace-schema'
import { environmentRepositoryRows, withProjectResourceLease } from '../project-resources/store'
import type { StandaloneAdmission } from './standalone-input'

/** First admission only: use the caller's existing workspace lease on both local and cloud machines. */
export async function defaultThreadRepository({ userId, workspaceId, environmentId }: StandaloneAdmission) {
  if (!environmentId) return null
  return withProjectResourceLease(userId, workspaceId, async tx => {
    const [environment] = await tx.select({
      configuration: workspaceEnvironments.configuration, repositories: workspaceEnvironments.repositories,
    }).from(workspaceEnvironments).where(and(
      eq(workspaceEnvironments.id, environmentId), eq(workspaceEnvironments.workspaceId, workspaceId),
      isNull(workspaceEnvironments.archivedAt),
      or(eq(workspaceEnvironments.scope, 'workspace'), eq(workspaceEnvironments.ownerId, userId)),
    ))
    if (!environment) throw new ActionFailureError('projectEnvironmentUnavailable')
    const rows = environmentRepositoryRows(environment)
    return rows.find(row => row.primary)?.key ?? rows.find(row => row.clone === 'start')?.key ?? null
  }, true)
}

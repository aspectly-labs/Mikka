import 'server-only'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { ActionFailureError } from '../action-error'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { db } from '../db'
import { agentRuns, deviceRepos, threads } from '../db/schema'
import { workspaceEnvironments } from '../db/workspace-schema'
import { ensureDeviceRepository } from '../device-repositories'
import { projectRepositoryKey } from '../project-resources/contracts'
import { environmentRepositoryRows, withProjectResourceLease } from '../project-resources/store'
import { standaloneRunBinding } from '../tenant-data/thread-bindings'
import type { StandaloneAdmission } from './standalone-input'

/** Read the server's binding again on the caller's transaction. The supplied
 * source identifies a row, never an authority to copy a worker definition. */
export async function lockDeviceThread(input: StandaloneAdmission, deviceId: string) {
  const { userId, workspaceId, threadId, botId, environmentId, sourceRun } = input
  const [thread] = await db.select({ id: threads.id }).from(threads).where(and(
    eq(threads.id, threadId), eq(threads.ownerId, userId), eq(threads.workspaceId, workspaceId),
    eq(threads.kind, 'work'), eq(threads.botId, botId), eq(threads.environmentId, environmentId),
    isNull(threads.issueId), isNull(threads.archivedAt),
  )).for('update')
  if (!thread) throw new ActionFailureError('threadCannotContinue')
  const [conflict] = await db.select({ id: agentRuns.id }).from(agentRuns).where(and(
    eq(agentRuns.threadId, threadId), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
    sourceRun ? inArray(agentRuns.status, UNFINISHED_RUN_STATUSES) : undefined,
  )).limit(1)
  if (conflict) throw new ActionFailureError('runAlreadyActive', { runId: conflict.id })
  if (!sourceRun) return
  const [source] = await db.select({
    agentId: agentRuns.agentId, deviceRepoId: agentRuns.deviceRepoId, baseBranch: agentRuns.baseBranch,
    agentDefinition: agentRuns.agentDefinition,
  }).from(agentRuns).where(and(
    eq(agentRuns.id, sourceRun.id), eq(agentRuns.userId, userId), eq(agentRuns.workspaceId, workspaceId),
    eq(agentRuns.threadId, threadId), eq(agentRuns.deviceId, deviceId), eq(agentRuns.kind, 'implement'),
    isNull(agentRuns.issueId), eq(agentRuns.botId, botId),
    isNull(agentRuns.deletedAt), isNull(agentRuns.parentRunId),
    sql`EXISTS (${standaloneRunBinding(userId, workspaceId, sourceRun.id, false, input.foremanAttemptId)})`,
  )).for('share')
  const definition = source?.agentDefinition
  if (!source?.deviceRepoId || definition?.projectExecution?.workspaceId !== workspaceId || definition.pinnedDeviceId !== deviceId ||
      definition.executionIdentity?.workspaceId !== workspaceId || definition.executionIdentity.botId !== botId ||
      definition.repositoryAdmission || definition.projectExecution.environment?.id !== environmentId) {
    throw new ActionFailureError('threadCannotContinue')
  }
  return { ...source, deviceRepoId: source.deviceRepoId, definition, execution: definition.projectExecution }
}

async function environmentDefault({ userId, workspaceId, environmentId }: StandaloneAdmission) {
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

export async function deviceThreadRepository(client: PoolClient, input: StandaloneAdmission, deviceId: string,
  source: Awaited<ReturnType<typeof lockDeviceThread>>) {
  const { userId, repositoryKey, threadId } = input
  const selected = repositoryKey === undefined ? undefined : projectRepositoryKey.safeParse(repositoryKey)
  if (selected && !selected.success) throw new ActionFailureError('repoPathInvalid')
  const key = source ? source.execution.repositoryKey : selected?.data ?? (input.repositories ? null : await environmentDefault(input))
  if (selected && selected.data !== key) throw new ActionFailureError('threadCannotContinue')

  const repoPath = key ?? `thread:${threadId}`
  if (!source) {
    if (key) {
      // Only standard GitHub keys have an unambiguous clone endpoint across transports.
      const remote = key.slice('v2/github.com/'.length)
      if (!key.startsWith('v2/github.com/') || !repositoryBindingMatches(key, remote)) {
        throw new ActionFailureError('repoPathInvalid')
      }
      await ensureDeviceRepository(userId, deviceId, remote, client)
    } else {
      await db.insert(deviceRepos).values({ id: randomUUID(), userId, deviceId, repoPath })
        .onConflictDoNothing({ target: [deviceRepos.deviceId, deviceRepos.repoPath] })
    }
  }
  const [repo] = await db.select({
    id: deviceRepos.id, remoteUrl: deviceRepos.remoteUrl, localPath: deviceRepos.localPath, baseBranch: deviceRepos.baseBranch,
  }).from(deviceRepos).where(and(
    eq(deviceRepos.userId, userId), eq(deviceRepos.deviceId, deviceId), eq(deviceRepos.repoPath, repoPath),
    source ? eq(deviceRepos.id, source.deviceRepoId) : undefined,
  )).for('share')
  if (!repo || (key ? !repositoryBindingMatches(key, repo.remoteUrl) : repo.remoteUrl !== null || repo.localPath !== null || repo.baseBranch !== null)) {
    throw new ActionFailureError('projectRepositoryDenied')
  }
  return { id: repo.id, repositoryKey: key, baseBranch: source ? source.baseBranch : repo.baseBranch }
}

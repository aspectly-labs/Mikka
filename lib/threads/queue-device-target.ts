import 'server-only'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, isNull, or } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import { ActionFailureError } from '../action-error'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { db } from '../db'
import { agentRuns, deviceRepos, threads } from '../db/schema'
import { workspaceEnvironments } from '../db/workspace-schema'
import { ensureDeviceRepository } from '../device-repositories'
import { effectiveAgentHarness, type OrderCandidate, type OrderHarness } from '../model-order-plan'
import { projectRepositoryKey } from '../project-resources/contracts'
import { environmentRepositoryRows, withProjectResourceLease } from '../project-resources/store'
import type { StandaloneAdmission } from './standalone-input'

type ModelOffer = Pick<OrderCandidate, 'harness' | 'model'>

/** Both CLIs are installed and neither the user nor a prior turn pinned an
 * Agent. A named model can also be offered outside the saved default list. */
export function deviceThreadHarness(order: { entries: readonly ModelOffer[]; preferredHarness: OrderHarness },
  model?: string, candidates: readonly ModelOffer[] = []) {
  if (!model) return effectiveAgentHarness(order.entries, order.preferredHarness)
  const selected = order.entries.filter(entry => entry.model === model)
  return effectiveAgentHarness(selected.length ? selected : candidates.filter(entry => entry.model === model),
    order.preferredHarness)
}

/** Read the server's binding again on the caller's transaction. The supplied
 * source identifies a row, never an authority to copy a worker definition. */
export async function lockDeviceThread(input: StandaloneAdmission, deviceId: string) {
  const { userId, workspaceId, threadId, environmentId, sourceRun } = input
  const [thread] = await db.select({ id: threads.id }).from(threads).where(and(
    eq(threads.id, threadId), eq(threads.ownerId, userId), eq(threads.workspaceId, workspaceId),
    eq(threads.kind, 'work'), isNull(threads.botId), isNull(threads.issueId), isNull(threads.archivedAt),
    environmentId === null ? isNull(threads.environmentId) : eq(threads.environmentId, environmentId),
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
    isNull(agentRuns.issueId), isNull(agentRuns.botId), isNull(agentRuns.deletedAt), isNull(agentRuns.parentRunId),
  )).for('share')
  const definition = source?.agentDefinition
  if (!source?.deviceRepoId || definition?.projectExecution?.workspaceId !== workspaceId || definition.pinnedDeviceId !== deviceId ||
      definition.executionIdentity?.workspaceId !== workspaceId || definition.repositoryAdmission ||
      (definition.projectExecution.environment?.id ?? null) !== environmentId) {
    throw new ActionFailureError('threadCannotContinue')
  }
  return { ...source, deviceRepoId: source.deviceRepoId, definition, execution: definition.projectExecution }
}

async function environmentDefault({ userId, workspaceId, environmentId }: StandaloneAdmission) {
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

export async function deviceThreadRepository(client: PoolClient, input: StandaloneAdmission, deviceId: string,
  source: Awaited<ReturnType<typeof lockDeviceThread>>) {
  const { userId, repositoryKey, threadId } = input
  const selected = repositoryKey === undefined ? undefined : projectRepositoryKey.safeParse(repositoryKey)
  if (selected && !selected.success) throw new ActionFailureError('repoPathInvalid')
  const key = source ? source.execution.repositoryKey : selected?.data ?? await environmentDefault(input)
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

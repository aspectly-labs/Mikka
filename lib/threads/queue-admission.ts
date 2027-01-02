import 'server-only'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import type { WorkerDefinitionSnapshot } from '../agent-kit/worker'
import { workerDefinitionDigest } from '../agent-kit/worker-digest'
import { db, withDatabaseClient } from '../db'
import { agentRuns } from '../db/schema'
import { freezeExecutionIdentity } from '../execution-identity'
import { buildFactoryExecutionEnvelope, enforceSourceFactoryExecution } from '../factory/execution-envelope'
import { frozenThreadRepositories } from '../project-resources/startup-repositories'
import type { ProjectExecutionSnapshot } from '../project-resources/contracts'
import {
  assertFrozenProjectExecution, assertProjectExecutionTarget, requireProjectResourceLease,
  withProjectExecution,
} from '../project-resources/store'
import { initializeWorkVisibility } from '../settings/work-creation'
import { captureTraceContext } from '../tracing/context'
import type { StandaloneAdmission } from './standalone-input'

export function withStandaloneAdmission<T>(client: PoolClient, input: StandaloneAdmission, work: () => Promise<T>): Promise<T> {
  if (!input.message.trim()) throw new ActionFailureError('runInvalid')
  // The Foreman supplies the configured Worker or an explicit account change.
  // A follow-up without a new selection keeps its locked source run.
  if (!input.sourceRun && !input.selection) throw new ActionFailureError('threadModelUnavailable')
  if (input.sourceRun && !input.sourceRun.agentDefinition?.agentProfile) throw new ActionFailureError('threadCannotContinue')
  if (input.selection && (!input.foremanAttemptId || !input.selection.agentProfile || input.selection.selectionMode !== 'picked' ||
      input.selection.target.kind !== input.machine.kind)) throw new ActionFailureError('threadCannotContinue')
  requireProjectResourceLease(input.userId, input.workspaceId)
  return withDatabaseClient(client, work)
}

export async function admitStandaloneExecution(input: StandaloneAdmission, options: {
  runtime: 'cloud' | 'local'; harness: 'codex' | 'claude_code' | 'cursor'; repositoryKey: string | null
  targetRepositoryKey?: string | null; baseBranch: string | null; frozen?: ProjectExecutionSnapshot
}): Promise<ProjectExecutionSnapshot> {
  const { userId, workspaceId, botId, environmentId } = input
  const admitted = await withProjectExecution({
    userId, workspaceId, issueId: null, botId, environmentId,
    threadRepositories: frozenThreadRepositories(options.frozen) ?? input.repositories,
    repositoryKey: options.repositoryKey, baseBranch: options.baseBranch,
    runtime: options.runtime, harness: options.harness, frozenCheckout: Boolean(options.frozen),
  }, async snapshot => snapshot, true)
  assertProjectExecutionTarget(admitted, {
    userId, workspaceId, runtime: options.runtime, harness: options.harness,
    repositoryKey: options.targetRepositoryKey !== undefined ? options.targetRepositoryKey : options.repositoryKey,
  })
  if (options.frozen) assertFrozenProjectExecution(options.frozen, admitted)
  return options.frozen ?? admitted
}

export async function sealStandaloneRun(client: PoolClient, input: StandaloneAdmission, options: {
  agentId: string; deviceId: string; deviceRepoId: string; definition: WorkerDefinitionSnapshot
  execution: ProjectExecutionSnapshot; isContinuation: boolean; freezeIdentity: boolean
}): Promise<string> {
  const { userId, workspaceId, threadId, botId, message } = input
  const { agentId, deviceId, deviceRepoId, definition, execution, isContinuation, freezeIdentity } = options
  delete definition.traceContext
  // New turns inherit the session and its permissions, never the last turn's
  // brief. The Foreman binds the current brief after admission, if supplied.
  delete definition.inputDigest
  definition.projectExecution = execution
  // A direct turn can produce files, even without a checkout. It has no
  // publication assignment, and a continuation retains its read-only ceiling.
  definition.factoryExecution = buildFactoryExecutionEnvelope({
    entrypoint: 'thread', issueId: null, requestedOutcome: input.readOnly ? 'answer' : 'deliverable',
    readOnly: input.readOnly || enforceSourceFactoryExecution(definition)?.readOnly || definition.readOnly,
  })
  if (definition.factoryExecution.readOnly) definition.readOnly = true
  definition.definitionDigest = workerDefinitionDigest(definition)
  if (freezeIdentity) {
    definition.executionIdentity = await freezeExecutionIdentity(client,
      { userId, botId, deviceId, agentDefinition: definition }, undefined, workspaceId)
  }
  if (definition.executionIdentity?.workspaceId !== workspaceId) throw new ActionFailureError('executionAccountUnavailable')
  const runId = randomUUID()
  const trace = captureTraceContext({ runId, threadId, posthogDistinctId: userId })
  if (trace) definition.traceContext = trace
  await db.insert(agentRuns).values({
    id: runId, userId, workspaceId, threadId, issueId: null, botId, agentId,
    deviceId, deviceRepoId, baseBranch: execution.baseBranch, prompt: message,
    promptTaskStart: 0, promptTaskLength: Array.from(message).length, agentDefinition: definition,
    status: 'queued', origin: 'web', kind: 'implement',
  })
  if (!isContinuation) await initializeWorkVisibility(client, { userId, workspaceId }, { kind: 'thread', id: runId })
  return runId
}

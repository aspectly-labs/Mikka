import 'server-only'
import { queueCloudRun } from '@/lib/computer/queue-run'
import { queueFactoryTask, type FactoryTaskTransaction } from './task-dispatch'
import type { ThreadReplacement } from '../thread-dispatch'
import type { TaskDispatchCommand } from './profile-request'
import { continuedRunPolicyCeiling } from '@/lib/computer/run-model'
import { refreshProfileQuota } from './profile-admission'
import { resolveRunOrigin } from '@/lib/run-origin'

/** The caller starts the thread machine and its lifecycle after this transaction commits. */
export async function queueFactoryCloudRun(pool: Parameters<typeof queueCloudRun>[0], actor: Parameters<typeof queueCloudRun>[1], input: Parameters<typeof queueCloudRun>[2] & { command?: TaskDispatchCommand; suggestionId?: string; replacement?: ThreadReplacement; sourceEventId?: string; ownerRequested?: boolean; factoryBotId?: string | null; needsSpec?: boolean },
  existing?: FactoryTaskTransaction) {
  if (await (await import('@/lib/code-review/request-authority')).requestedCodeReviewReadOnly(actor.userId, input.sourceEventId)) input = { ...input, readOnly: true }
  input = { ...input, policyCeiling: await continuedRunPolicyCeiling(pool, actor.userId, input.issueId, input.threadRunId, input.policyCeiling) }
  const previous = input.threadRunId ? (await pool.query(`SELECT t."botId",t.status FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" WHERE a."runId"=$1 AND t."userId"=$2 ORDER BY a.position DESC LIMIT 1`, [input.threadRunId, actor.userId])).rows[0] : undefined
  await refreshProfileQuota(pool, { ownerId: actor.userId, workspaceId: actor.workspaceId, agentId: input.agentId,
    model: input.model, subscriptionBindingId: input.subscriptionBindingId, selection: input.agentProfile })
  return queueFactoryTask(pool, actor.userId, {
    suggestion: input.suggestionId ? { id: input.suggestionId, botId: input.botId, workspaceId: actor.workspaceId } : undefined,
    command: input.command, issueId: input.issueId, botId: previous && !['cancelled','revoked'].includes(previous.status) ? previous.botId : input.factoryBotId !== undefined ? input.factoryBotId : input.withoutBot ? null : input.botId, agentId: input.agentId, deviceRepoId: input.deviceRepoId,
    readOnly: input.readOnly, ownerRequested: input.ownerRequested || Boolean(input.sourceEventId),
    note: input.note, key: input.idempotencyKey, previousRunId: input.threadRunId, sourceEventId: input.sourceEventId, needsSpec: input.needsSpec,
    replacement: input.replacement && { ...input.replacement, cloudWorkspaceId: actor.workspaceId },
    ...(input.forkParentRunId ? { fork: { workspaceId: actor.workspaceId, parentRunId: input.forkParentRunId } } : {}),
    selection: [input.model, input.apiKeyId, input.subscriptionBindingId, null /* reserved fingerprint slot */, Boolean(input.readOnly), input.execution?.id, ...(input.allowLocalRecovery === true ? [{ allowLocalRecovery: true }] : []), ...(input.modelDispatch ? [{ modelDispatch: input.modelDispatch }] : []), ...(input.agentProfile ? [{ agentProfile: input.agentProfile }] : []), ...(input.policyCeiling ? [{ policyCeiling: input.policyCeiling }] : []), ...(input.followUpControl ? [{ followUpControl: input.followUpControl }] : []),
      ...(input.allowGitHubWrite === false ? [{ allowGitHubWrite: false }] : [])],
    queue: (tx, _owner, _request, _bot, context) => queueCloudRun(pool, actor, { ...input,
      // The Factory's own cloud queue is the entry when the caller named none.
      ...resolveRunOrigin({ explicit: input.origin ? { origin: input.origin, originRef: input.originRef } : null, defaultOrigin: 'factory' }),
      readOnly: context.stage === 'spec' || Boolean(input.readOnly) || Boolean(context.readOnly),
      allowGitHubWrite: input.allowGitHubWrite === false ? false : context.allowGitHubWrite,
      factoryExecution: context.factoryExecution,
      sourceEventId: context.sourceEventId, idempotencyKey: `factory:${context.attemptId}` }, tx, context),
  }, existing)
}

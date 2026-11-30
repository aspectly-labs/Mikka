import 'server-only'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { WorkspaceReviewError, type TaskNativeReviewSubmission } from '@mikka/protocol/coding-workspace-review'
import { deploymentStage } from '../../deployment-stage.mjs'
import { isProductionEnv } from '../../env/public'
import { factoryEventId } from '../../factory/event-id'
import { withReviewTransaction } from '../diff/authority'
import { assertBatchMaskPolicy, insertNativeReviewBatch, lockReviewBoard, maskedReviewText, readReviewBatch,
  requireNativeReviewBatch, type NativeReviewBatch } from '../diff/batch-store'
import { assertFeedbackFactory, currentReviewFactory, freezeReviewFactory, lockReviewFeedbackTarget } from '../diff/feedback-factory'
import { nativeReviewFeedbackText } from '../diff/feedback'
import { readNativeFeedbackSource, assertNativeFeedbackAssociation } from '../diff/native-feedback-source'
import { deliverNativeAgentReview } from '../diff/agent-delivery'
import { deliverNativeGitHubReview } from '../diff/github-delivery'
import { diffDigest } from '../diff/patch'
import { taskNativeCommentAnchor } from './anchor'
import { assertCurrentTaskReview, selectedTaskNativeReview } from './context'
import { TaskReviewDenied, type TaskReviewHttpInput, type TaskReviewHttpResult } from './http'
import { priorTaskSendPlan, retainTaskSendPlan, semanticTaskSendPlan, type SendPlan } from './send-plan'
import { renderTaskSendReceipt } from './send'

/** The native source enters the original parent/child prepare transaction.
 * Provider and Agent effects remain owned by their existing delivery kernels. */
export async function sendNativeTaskReview(input: TaskReviewHttpInput, submission: TaskNativeReviewSubmission): Promise<TaskReviewHttpResult> {
  const { deps, actor, taskId, request } = input
  // A reader-only release must preserve the current production rollback floor.
  const stage = deploymentStage()
  if (stage === 'production' || (stage === undefined && isProductionEnv()))
    throw new WorkspaceReviewError('workspace_review_unavailable')
  const context = await selectedTaskNativeReview(deps, actor, taskId, submission.nativeRef, request.signal)
  if (actor.credential.kind !== 'session' || actor.userId !== context.ownerId || context.scope.identity.ownerId !== actor.userId)
    throw new TaskReviewDenied('not_owner_send')
  const { runId, repoId } = context.scope.identity, { idempotencyKey, ...payload } = submission
  const requestId = factoryEventId('workspace-task-send', JSON.stringify([taskId, actor.userId, idempotencyKey]))
  const fingerprint = diffDigest(JSON.stringify(payload))
  const submissionDigest = diffDigest(JSON.stringify({ ...payload,
    comments: [...payload.comments].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), attachedChecks: [...payload.attachedChecks].sort() }))
  const existing = await withReviewTransaction(deps.database, deps.membership, actor, runId, repoId, async (tx, scope) => ({
    exact: await priorTaskSendPlan(tx, actor, scope, requestId, fingerprint),
    semantic: await semanticTaskSendPlan(tx, actor, scope, submissionDigest),
  }), { signal: request.signal })
  let plan = existing.exact
  if (!plan) {
    // Existing canonical plans recover their original frozen effects even when
    // the PR moved. Only an actual new prepare needs current provider source.
    const proof = existing.semantic ? undefined : await readNativeFeedbackSource(deps, actor, context.scope,
      submission.nativeRef, submission.sourceVersion, submission.comments.map(comment => comment.path), submission.attachedChecks,
      { deadline: Date.now() + 25_000, signal: request.signal })
    plan = await withReviewTransaction(deps.database, deps.membership, actor, runId, repoId, async (tx, scope) =>
      retainTaskSendPlan(tx, actor, scope, { requestId, fingerprint, submissionDigest }, async revision => {
        if (!proof) throw new WorkspaceReviewError('workspace_snapshot_outdated')
        await assertCurrentTaskReview(tx, actor, context)
        await assertNativeFeedbackAssociation(tx, scope, proof.source)
        if (!proof.grant.verifyCredential) throw new WorkspaceReviewError('workspace_review_github_forbidden')
        await proof.grant.verifyCredential(tx)
        const masks = proof.masks
        const comments = submission.comments.map((comment, index) => {
          const patch = proof.patches.get(comment.path)
          if (!patch) throw new WorkspaceReviewError('workspace_review_anchor_invalid')
          return { id: factoryEventId('workspace-task-comment', `${requestId}:${index}`),
            anchor: taskNativeCommentAnchor(patch, comment), body: maskedReviewText(comment.body, masks, 4000) }
        }).sort((left, right) => left.id.localeCompare(right.id))
        const commentIds = comments.map(comment => comment.id), note = maskedReviewText(submission.note?.trim() ?? '', masks, 4000)
        const factory = await freezeReviewFactory(tx, scope, { revision: { headSha: proof.source.reference.headSha },
          ...(proof.source.factory ? { factory: proof.source.factory } : {}) }, await currentReviewFactory(tx, scope))
        if (Boolean(factory) !== Boolean(proof.source.factory)) throw new WorkspaceReviewError('workspace_snapshot_outdated')
        const failedCheckRefs = [...submission.attachedChecks].sort(), checks = proof.checks
        const common = { version: 2 as const, runId, repoId, sourceVersion: submission.sourceVersion, source: proof.source, commentIds }
        const agent = { batchId: factoryEventId('workspace-task-agent-batch', requestId),
          requestId: factoryEventId('workspace-task-agent-request', requestId), expectedRevision: revision }
        const frozenAgent: NativeReviewBatch = { ...common, agent: {
          text: nativeReviewFeedbackText(scope, proof.source, submission.sourceVersion, comments, note, failedCheckRefs, checks),
          comments, note, failedCheckRefs, ...(checks.length ? { failedChecks: checks } : {}), ...(factory ? { factory } : {}),
        } }
        await insertNativeReviewBatch(tx, actor, scope, { id: agent.batchId, requestId: agent.requestId,
          requestDigest: diffDigest(JSON.stringify(['mikka-native-agent:v2', agent, frozenAgent])), expectedRevision: revision,
          destination: 'agent', frozen: frozenAgent }, revision)
        const github = { batchId: factoryEventId('workspace-task-github-batch', requestId), requestId: factoryEventId('workspace-task-github-request', requestId),
          expectedRevision: (await lockReviewBoard(tx, scope)).revision }
        const nativeNote = [note, ...(checks.length ? [`Failed checks for the reviewed commit:\n${JSON.stringify(checks)}`] : [])].filter(Boolean).join('\n\n')
        if (nativeNote.length > 4000) throw new CodingWorkspaceError('workspace_limit_exceeded')
        const frozenGithub: NativeReviewBatch = { ...common, native: { githubAccountId: proof.grant.githubAccountId,
          write: { kind: 'github_review', event: 'REQUEST_CHANGES', note: nativeNote, comments } } }
        await insertNativeReviewBatch(tx, actor, scope, { id: github.batchId, requestId: github.requestId,
          requestDigest: diffDigest(JSON.stringify(['mikka-native-github:v2', github, frozenGithub])), expectedRevision: github.expectedRevision,
          destination: 'github', frozen: frozenGithub }, github.expectedRevision)
        await assertBatchMaskPolicy(actor, scope, masks)
        return { version: 1, id: requestId, submissionDigest, agent, github } satisfies SendPlan
      }), { signal: request.signal, beforeRunLock: tx => lockReviewFeedbackTarget(tx, context.scope) })
  }
  const frozen = plan
  if (!frozen.github) throw new WorkspaceReviewError('workspace_review_conflict')
  const agent = await readReviewBatch(deps.database, actor, context.scope, frozen.agent.batchId)
  let github = await readReviewBatch(deps.database, actor, context.scope, frozen.github.batchId)
  requireNativeReviewBatch(agent); requireNativeReviewBatch(github)
  let effectError: CodingWorkspaceError | WorkspaceReviewError | undefined
  try {
    if (github.state !== 'accepted' && github.state !== 'rejected') {
      await deliverNativeGitHubReview(deps, actor, runId, repoId, github.id, request.signal, {
        lock: tx => lockReviewFeedbackTarget(tx, context.scope), check: async (tx, scope) => {
          await assertCurrentTaskReview(tx, actor, context)
          await assertFeedbackFactory(tx, scope, agent.input.agent?.factory)
        },
      })
      github = await readReviewBatch(deps.database, actor, context.scope, frozen.github.batchId)
    }
    if (github.state === 'accepted' && agent.state === 'prepared')
      await deliverNativeAgentReview(deps, actor, runId, repoId, agent.id, request.signal, async (tx, scope) => {
        await assertCurrentTaskReview(tx, actor, context)
        await assertNativeFeedbackAssociation(tx, scope, agent.input.source)
      })
  } catch (error) {
    if (!(error instanceof CodingWorkspaceError) && !(error instanceof WorkspaceReviewError)) throw error
    effectError = error
  }
  return { context, render: (tx, scope) => renderTaskSendReceipt(tx, actor, scope, frozen,
    { nativeRef: submission.nativeRef, sourceVersion: submission.sourceVersion }, effectError) }
}

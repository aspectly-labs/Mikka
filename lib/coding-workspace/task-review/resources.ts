import 'server-only'
import { z } from 'zod'
import { WorkspaceReviewError } from '@mikka/protocol/coding-workspace-review'
import type { ReviewResources } from '../../code-review/contract'
import { hostedTaskEnabled } from '../../cloud-computer/sponsored-task'
import { ReviewAuthorityError } from '../review-authority'
import { taskReviewAuthority } from '../http'
import { readExecutionThreadId } from '../../thread-lifecycle-owner'
import { assertCurrentTaskReview, currentTaskReview } from './context'
import type { TaskReviewHttpInput, TaskReviewHttpResult } from './http'
import { summarySnapshot } from './read'

/** Locators confer no new access to files or private thread contents. Their
 * native endpoints retain their own live source, viewer and PAT checks. */
export async function readTaskReviewResources(input: TaskReviewHttpInput): Promise<TaskReviewHttpResult> {
  z.strictObject({ workspaceId: z.uuid().optional() }).parse(input.input)
  const context = await currentTaskReview(input.deps, input.actor, input.taskId, input.request.signal)
  if (!context) return { context: null, render: async () => ({ body: null }) }
  const selected = await summarySnapshot(input.deps.database, context.scope)
  if (selected?.sourceAccess || selected?.pullRequest) {
    if (!input.deps.external) throw new WorkspaceReviewError('workspace_review_github_unavailable')
    await input.deps.external.verify(context.scope, selected)
  }
  let interactiveTerminalAvailable = false
  if (input.actor.userId === context.scope.identity.ownerId && hostedTaskEnabled(context.scope.identity.workspaceId)) {
    try {
      const authority = await taskReviewAuthority(input.request,input.taskId,{
        runId:context.scope.identity.runId,workspaceId:context.scope.identity.workspaceId,
      })
      interactiveTerminalAvailable = Boolean(authority.nativeExitedProof && authority.sponsoredPlacement &&
        (authority.machineStatus === 'running' ||
         (authority.machineStatus === 'paused' && authority.sponsoredPlacement.checkpoint)))
    } catch (error) {
      if (!(error instanceof ReviewAuthorityError)) throw error
    }
  }
  return { context, render: async (tx, scope) => {
    await assertCurrentTaskReview(tx, input.actor, context)
    if ((await summarySnapshot(tx, scope))?.id !== selected?.id) throw new WorkspaceReviewError('workspace_snapshot_outdated')
    const { runId, repoId, workspaceId, ownerId } = scope.identity
    const threadId = await readExecutionThreadId(tx, { ownerId, workspaceId, runId })
    const body: ReviewResources = { taskId: input.taskId,
      workspace: { runId, repoId, workspaceId },
      run: threadId ? { id: runId, threadId, status: scope.status } : null,
      interactiveTerminalAvailable, live: { workspaceId },
    }
    return { body }
  } }
}

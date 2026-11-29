import 'server-only'
import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { reviewAttachedCheck, WorkspaceReviewError, type TaskReviewNativeRef } from '@mikka/protocol/coding-workspace-review'
import { maskDeep } from '../../secrets/mask'
import type { RequestBudget } from '../../request-budget'
import type { ReviewActor, ReviewScope } from './authority'
import type { DiffDependencies } from './service'
import { nativeBatchSource, reviewMasks, type NativeReviewBatch } from './batch-store'
import { associatedGitHubPull, readGitHubPull, readGitHubPullManifest, readNativeGitHubFile } from './github'
import { nativeReviewUserGrant } from './github-write'
import { readNativeReviewChecks } from '../task-review/github-checks'
import type { NativeFilePatch } from './github-patch'
import { validatePatchAnchorGeometry } from './patch'

const outdated = () => new WorkspaceReviewError('workspace_snapshot_outdated')

/** Prove the complete immutable source, using the same provider and limits as
 * native Reviewed and diff reads. No snapshot, observation or comment is saved. */
export async function readNativeFeedbackSource(deps: DiffDependencies, actor: ReviewActor, scope: ReviewScope,
  reference: TaskReviewNativeRef, sourceVersion: string, paths: string[], attachedChecks: string[], budget: RequestBudget) {
  if (reference.runId !== scope.identity.runId || reference.repoId !== scope.identity.repoId) throw outdated()
  if (new Set(attachedChecks).size !== attachedChecks.length) throw new CodingWorkspaceError('workspace_invalid_request')
  const associated = await associatedGitHubPull(deps.database, scope)
  if (associated.number !== reference.number) throw outdated()
  const masks = await reviewMasks(actor, scope)
  const grant = await nativeReviewUserGrant(actor.userId, scope.identity.repositoryKey, reference.repositoryId, budget)
  const manifest = await readGitHubPullManifest(grant, reference.repoId, associated, budget, reference)
  if (manifest.revision.version !== sourceVersion || manifest.pullRequest.state !== 'open') throw outdated()
  const patches = new Map<string, NativeFilePatch>()
  for (const path of new Set(paths)) {
    const file = manifest.files.find(file => file.path === path)
    if (!file) throw new WorkspaceReviewError('workspace_review_anchor_invalid')
    const patch = await readNativeGitHubFile(grant, reference, sourceVersion, file, masks[0]!)
    if (masks.some(mask => !isDeepStrictEqual(maskDeep(patch, mask), patch))) throw new CodingWorkspaceError('workspace_path_unavailable')
    patches.set(path, patch)
  }
  const observation = attachedChecks.length ? await readNativeReviewChecks(grant, reference.headSha, masks) : undefined
  const checks = attachedChecks.map(id => {
    const check = observation?.checks.find(check => id === `github-native-check:${reference.repositoryId}:${reference.headSha}:${check.kind}:${check.nativeId}`)
    if (!check || check.status !== 'failed') throw new WorkspaceReviewError('workspace_review_unavailable')
    return reviewAttachedCheck.parse({ id, name: check.name, status: 'failed', headSha: reference.headSha,
      logExcerpt: check.logExcerpt, logTruncated: check.logTruncated })
  }).sort((left, right) => left.id.localeCompare(right.id))
  const last = await readGitHubPull(grant, reference.number)
  if (last.head.sha !== reference.headSha || last.base.sha !== reference.baseSha || last.state !== 'open' || last.merged) throw outdated()
  const source = nativeBatchSource.parse({ kind: 'github_pull_request', reference, diffBaseSha: manifest.revision.baseSha,
    manifestComplete: true, ...(manifest.factory ? { factory: manifest.factory } : {}) })
  return { grant, manifest, patches, checks, masks, source }
}

/** Call under the original publication/Factory locks before new effects. The
 * immutable native locator is not itself authority or a current Task binding. */
export async function assertNativeFeedbackAssociation(tx: Pick<PoolClient, 'query'>, scope: ReviewScope, source: NativeReviewBatch['source']) {
  const current = await associatedGitHubPull(tx, scope)
  if (current.number !== source.reference.number || !isDeepStrictEqual(current.factory, source.factory)) throw outdated()
}

export function assertNativeFeedbackAnchors(input: NativeReviewBatch, proof: Awaited<ReturnType<typeof readNativeFeedbackSource>>) {
  if (!isDeepStrictEqual(input.source, proof.source) || input.sourceVersion !== proof.manifest.revision.version) throw outdated()
  for (const comment of input.agent?.comments ?? input.native?.write.comments ?? []) {
    const patch = proof.patches.get(comment.anchor.path)
    if (!patch || comment.anchor.fileVersion !== patch.file.fileVersion) throw outdated()
    validatePatchAnchorGeometry(comment.anchor, patch)
  }
}

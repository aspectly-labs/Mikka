import 'server-only'
import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { reviewedFileChange, taskReviewNativeRef, WORKSPACE_DIFF_MAX_PAGE, WorkspaceReviewError,
  type TaskReviewNativeRef } from '@mikka/protocol/coding-workspace-review'
import { factoryEventId } from '../../factory/event-id'
import { runChanged } from '../../live/panels'
import { remainingRequestBudget, type RequestBudget } from '../../request-budget'
import { maskDeep } from '../../secrets/mask'
import type { ReviewActor, ReviewScope } from '../diff/authority'
import { assertBatchMaskPolicy, lockReviewBoard, reviewMasks } from '../diff/batch-store'
import { associatedGitHubPull, readGitHubPullManifest } from '../diff/github'
import { nativeReviewUserGrant } from '../diff/github-write'
import { diffDigest } from '../diff/patch'
import type { ReviewMutationReceipt } from '../diff/review'
import { assertCurrentTaskReview, currentTaskReview, selectedTaskNativeReview, type TaskReviewContext } from './context'
import type { TaskReviewHttpInput, TaskReviewHttpResult } from './http'

export const nativeReviewedRequest = z.strictObject({ workspaceId: z.uuid().optional(), nativeRef: taskReviewNativeRef,
  idempotencyKey: z.string().min(1).max(200), expectedRevision: z.number().int().nonnegative(),
  files: z.array(reviewedFileChange).min(1).max(WORKSPACE_DIFF_MAX_PAGE) })
const querySchema = z.strictObject({ workspaceId: z.uuid().optional(), nativeRef: z.string().min(1).max(2048),
  paths: z.string().min(1).max(128 * 1024) })
const pathsSchema = z.array(reviewedFileChange.shape.path).min(1).max(WORKSPACE_DIFF_MAX_PAGE)
const outdated = () => new WorkspaceReviewError('workspace_snapshot_outdated')
const conflict = () => new WorkspaceReviewError('workspace_review_conflict')
type Query = Pick<PoolClient, 'query'>
function json(value: string): unknown {
  try { return JSON.parse(value) }
  // error-cause: malformed client JSON has no useful public diagnostic text.
  catch { throw new CodingWorkspaceError('workspace_invalid_request') }
}
function distinct(paths: string[]) {
  if (new Set(paths).size !== paths.length) throw new CodingWorkspaceError('workspace_invalid_request')
}
function checkBudget(budget: RequestBudget) {
  try { remainingRequestBudget(budget) } catch (cause) { throw new WorkspaceReviewError('workspace_review_github_unavailable', { cause }) }
}

/** This is an exact original receipt, not a latest-source lookup. The final
 * HTTP authority lease still checks the original Run and current local ACL. */
async function priorReceipt(database: Query, actor: ReviewActor, scope: ReviewScope, requestId: string, fingerprint: string) {
  const { rows: [prior] } = await database.query<{ fingerprint: string; response: ReviewMutationReceipt }>(
    'SELECT fingerprint,response FROM coding_workspace_review_receipts WHERE "boardId"=$1 AND "userId"=$2 AND "requestId"=$3',
    [scope.boardId, actor.userId, requestId])
  if (prior && prior.fingerprint !== fingerprint) throw conflict()
  return prior?.response
}

/** One bounded manifest for every selected path. All provider I/O finishes
 * before render enters the shared final-authority transaction. */
async function prepare(input: TaskReviewHttpInput, reference: TaskReviewNativeRef, paths: string[],
  budget: RequestBudget, selected?: TaskReviewContext) {
  const { deps, actor, taskId, request } = input
  distinct(paths)
  const context = await currentTaskReview(deps, actor, taskId, request.signal)
  if (!context || context.scope.identity.runId !== reference.runId || context.scope.identity.repoId !== reference.repoId
    || (selected && !isDeepStrictEqual(selected.scope.identity, context.scope.identity))) throw outdated()
  const associated = await associatedGitHubPull(deps.database, context.scope)
  if (associated.number !== reference.number) throw outdated()
  const masks = await reviewMasks(actor, context.scope)
  const grant = await nativeReviewUserGrant(actor.userId, context.scope.identity.repositoryKey, reference.repositoryId, budget)
  const manifest = await readGitHubPullManifest(grant, reference.repoId, associated, budget, reference)
  const byPath = new Map(manifest.files.map(file => [file.path, file]))
  const files = paths.map(path => {
    const file = byPath.get(path)
    if (!file) throw outdated()
    return file
  })
  if (masks.some(mask => !isDeepStrictEqual(maskDeep({ nativeRef: reference, files }, mask), { nativeRef: reference, files })))
    throw new CodingWorkspaceError('workspace_path_unavailable')
  checkBudget(budget)
  const verify = async (tx: PoolClient, scope: ReviewScope) => {
    await assertCurrentTaskReview(tx, actor, context)
    if (!isDeepStrictEqual(await associatedGitHubPull(tx, scope), associated)) throw outdated()
    if (!grant.verifyCredential) throw new WorkspaceReviewError('workspace_review_unavailable')
    await grant.verifyCredential(tx)
    await assertBatchMaskPolicy(actor, scope, masks)
    checkBudget(budget)
  }
  return { context, files, verify, maskPolicies: masks.map(mask => mask.sourcePolicy!) }
}

export async function readNativeTaskReviewedFiles(input: TaskReviewHttpInput): Promise<TaskReviewHttpResult> {
  const budget = { deadline: Date.now() + 25_000, signal: input.request.signal }, query = querySchema.parse(input.input)
  const reference = taskReviewNativeRef.parse(json(query.nativeRef)), paths = pathsSchema.parse(json(query.paths))
  const proof = await prepare(input, reference, paths, budget)
  return { context: proof.context, render: async (tx, scope) => {
    const board = await lockReviewBoard(tx, scope)
    await proof.verify(tx, scope)
    const { rows } = await tx.query<{ path: string; fileVersion: string }>(
      'SELECT path,"fileVersion" FROM coding_workspace_reviewed_files WHERE "boardId"=$1 AND "userId"=$2 AND path=ANY($3::text[])',
      [scope.boardId, input.actor.userId, paths])
    const reviewed = new Map(rows.map(row => [row.path, row.fileVersion]))
    checkBudget(budget)
    return { maskPolicies: proof.maskPolicies, body: { nativeRef: reference, boardRevision: board.revision,
      files: proof.files.map(file => ({ path: file.path, fileVersion: file.fileVersion, reviewed: reviewed.get(file.path) === file.fileVersion })) } }
  } }
}

export async function markNativeTaskReviewFiles(input: TaskReviewHttpInput,
  value: z.infer<typeof nativeReviewedRequest>): Promise<TaskReviewHttpResult> {
  const budget = { deadline: Date.now() + 25_000, signal: input.request.signal }, { actor, deps, taskId } = input
  if (actor.credential.kind === 'device') throw new WorkspaceReviewError('workspace_review_unavailable')
  distinct(value.files.map(file => file.path))
  const context = await selectedTaskNativeReview(deps, actor, taskId, value.nativeRef, input.request.signal)
  const requestId = factoryEventId('workspace-task-reviewed', JSON.stringify([taskId, actor.userId, value.idempotencyKey]))
  const fingerprint = diffDigest(JSON.stringify(['native-reviewed', value.nativeRef,
    { action: 'reviewed', requestId, expectedRevision: value.expectedRevision, files: value.files }]))
  if (await priorReceipt(deps.database, actor, context.scope, requestId, fingerprint)) return { context, render: async (tx, scope) => {
    const prior = await priorReceipt(tx, actor, scope, requestId, fingerprint)
    if (!prior) throw conflict()
    return { body: { nativeRef: value.nativeRef, ...prior } }
  } }
  const proof = await prepare(input, value.nativeRef, value.files.map(file => file.path), budget, context)
  if (value.files.some((file, index) => file.fileVersion !== proof.files[index]!.fileVersion)) throw outdated()
  return { context, render: async (tx, scope) => {
    const board = await lockReviewBoard(tx, scope)
    const prior = await priorReceipt(tx, actor, scope, requestId, fingerprint)
    if (prior) return { body: { nativeRef: value.nativeRef, ...prior } }
    await proof.verify(tx, scope)
    if (board.revision !== value.expectedRevision) throw conflict()
    const count = await tx.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM coding_workspace_review_receipts WHERE "boardId"=$1', [scope.boardId])
    if (count.rows[0]!.count >= 50_000) throw new CodingWorkspaceError('workspace_limit_exceeded')
    // At most two statements for the entire selected set. Unreview keeps the
    // original version predicate so it cannot remove a later version's mark.
    await tx.query(`INSERT INTO coding_workspace_reviewed_files ("boardId","userId",path,"fileVersion")
      SELECT $1,$2,f.path,f."fileVersion" FROM jsonb_to_recordset($3::jsonb) AS f(path text,"fileVersion" text,reviewed boolean) WHERE f.reviewed
      ON CONFLICT ("boardId","userId",path) DO UPDATE SET "fileVersion"=EXCLUDED."fileVersion","reviewedAt"=clock_timestamp()`,
    [scope.boardId, actor.userId, JSON.stringify(value.files)])
    await tx.query(`DELETE FROM coding_workspace_reviewed_files r USING
      jsonb_to_recordset($3::jsonb) AS f(path text,"fileVersion" text,reviewed boolean)
      WHERE r."boardId"=$1 AND r."userId"=$2 AND NOT f.reviewed AND r.path=f.path AND r."fileVersion"=f."fileVersion"`,
    [scope.boardId, actor.userId, JSON.stringify(value.files)])
    const receipt: ReviewMutationReceipt = { requestId, action: 'reviewed', revision: board.revision + 1, changed: value.files.length }
    await tx.query('UPDATE coding_workspace_review_boards SET revision=revision+1,"updatedAt"=clock_timestamp() WHERE id=$1', [scope.boardId])
    await tx.query(`INSERT INTO coding_workspace_review_receipts ("boardId","userId","requestId",fingerprint,action,response)
      VALUES ($1,$2,$3,$4,'reviewed',$5)`, [scope.boardId, actor.userId, requestId, fingerprint, receipt])
    await runChanged(tx, context.scope.identity.runId)
    checkBudget(budget)
    return { maskPolicies: proof.maskPolicies, body: { nativeRef: value.nativeRef, ...receipt } }
  } }
}

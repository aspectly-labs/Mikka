import 'server-only'
import type { PoolClient, QueryResultRow } from 'pg'
import { sql, type SQL } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { reviewBatchRequest, WorkspaceReviewError, type DiffSnapshot, type ReviewBatchReceipt, type ReviewBatchRequest } from '@mikka/protocol/coding-workspace-review'
import { agentRuns, runMessages } from '@/lib/db/schema'
import { UNFINISHED_RUN_STATUSES } from '../../agent-run-statuses'
import { readRunChain } from '../../threads/read'
import { sendOwnedRunMessageInTransaction } from '../../run-control'
import { notifyDeviceWork } from '../../device-gateway-notify'
import { runChanged } from '../../live/panels'
import { authorizeBlueprintWorker } from '../../factory/blueprint-authority'
import { factoryEventId } from '../../factory/event-id'
import { FactoryError } from '../../factory/contract'
import { factoryRuntimeForBot } from '../../factory/runtime'
import { automaticFactoryDispatch } from '../../factory/automatic-dispatch'
import { beginFactoryTransaction, commitFactoryTransaction, rollbackFactoryTransaction, forgetFactoryTransaction } from '../../factory/transaction'
import { withProjectResourceLease } from '../../project-resources/store'
import { tokenWorkspace } from '../../tokens/principal'
import { ActionFailureError } from '../../action-error'
import { resolveReviewScope, withReviewTransaction, type ReviewActor, type ReviewScope } from './authority'
import { readDiffSnapshot } from './store'
import type { DiffDependencies } from './service'
import { diffDigest } from './patch'
import { assertBatchMaskPolicy, assertBatchSafe, batchReceipt, freezeReviewComments, insertReviewBatch, lockReviewBoard,
  maskedReviewText, priorReviewBatch, readReviewBatch, requireLegacyReviewBatch, requireNativeReviewBatch, reviewMasks, settleReviewBatch, type ReviewBatchRow } from './batch-store'
import { reviewDisplayText } from './feedback'
import { assertFeedbackFactory, freezeReviewFactory, lockReviewFeedbackTarget } from './feedback-factory'
import { nativeReviewSourceWitness, reviewSourceWitness } from './feedback-source'
import { associatedGitHubPull } from './github'
import { freezeAttachedReviewChecks } from '../task-review/checks'
import { assertNativeFeedbackAnchors, assertNativeFeedbackAssociation } from './native-feedback-source'

const dialect = new PgDialect()
const querySql = <T extends QueryResultRow = QueryResultRow>(tx: PoolClient, statement: SQL) => {
  const { sql: text, params } = dialect.sqlToQuery(statement)
  return tx.query<T>(text, params)
}
const live = (status: string) => UNFINISHED_RUN_STATUSES.some(value => value === status)
const outdated = () => new WorkspaceReviewError('workspace_snapshot_outdated')
function owner(actor: ReviewActor, scope: ReviewScope) {
  if (actor.credential.kind !== 'session' || scope.identity.ownerId !== actor.userId)
    throw new WorkspaceReviewError('workspace_review_unavailable')
}

async function checkReferences(tx: PoolClient, actor: ReviewActor, scope: ReviewScope, snapshot: DiffSnapshot,
  input: ReviewBatchRequest, masks: Awaited<ReturnType<typeof reviewMasks>>) {
  for (const reference of input.failedCheckRefs) {
    if (reference.startsWith('github-check:')) continue
    const [kind, id, extra] = reference.split(':')
    if (extra !== undefined || !z.uuid().safeParse(id).success) throw new CodingWorkspaceError('workspace_invalid_request')
    const result = kind === 'run-report'
      ? await querySql(tx, sql`SELECT 1 FROM ${agentRuns} WHERE id=${id} AND id=${scope.identity.runId} AND "userId"=${scope.identity.ownerId} AND report IS NOT NULL`)
      : kind === 'run-chunk'
        ? await tx.query('SELECT 1 FROM run_chunks WHERE id=$1 AND "runId"=$2', [id, scope.identity.runId])
        : kind === 'factory-attempt' && input.factory
          ? await tx.query('SELECT 1 FROM factory_attempts WHERE id=$1 AND "taskId"=$2 AND id=$3', [id, input.factory.taskId, input.factory.attemptId])
          : null
    if (!result?.rowCount) throw new WorkspaceReviewError('workspace_review_unavailable')
  }
  return freezeAttachedReviewChecks(tx, actor, scope, snapshot, input.failedCheckRefs.filter(ref => ref.startsWith('github-check:')), masks)
}

/** Shared composition point for the Task's single send transaction. It only
 * freezes the existing batch; the established delivery path owns its effect. */
export async function prepareAgentReviewInTransaction(tx: PoolClient, actor: ReviewActor, scope: ReviewScope, input: ReviewBatchRequest) {
    const { runId, repoId } = scope.identity
  const requestDigest = diffDigest(JSON.stringify(input))
    owner(actor, scope)
    const board = await lockReviewBoard(tx, scope)
    const prior = await priorReviewBatch(tx, actor, scope, input.requestId, requestDigest)
    if (prior) return prior
    const snapshot = await readDiffSnapshot(tx, scope, input.snapshotId)
    if (snapshot.revision.version !== input.sourceVersion || snapshot.availability === 'unavailable') throw outdated()
    const masks = await reviewMasks(actor, scope)
    const comments = await freezeReviewComments(tx, actor, scope, snapshot, input.commentIds, masks)
    const failedChecks = await checkReferences(tx, actor, scope, snapshot, input, masks)
    const factory = await freezeReviewFactory(tx, scope, snapshot, input.factory)
    const note = maskedReviewText(input.note ?? '', masks, 4000)
    const failedCheckRefs = [...new Set(input.failedCheckRefs.map(value => maskedReviewText(value, masks, 2000)))].sort()
    const row = await insertReviewBatch(tx, actor, scope, snapshot, { id: input.batchId, requestId: input.requestId,
      requestDigest, expectedRevision: input.expectedRevision, destination: 'agent', frozen: {
        version: 1, runId, repoId, sourceVersion: snapshot.revision.version, commentIds: comments.map(comment => comment.id),
        agent: { comments, note, failedCheckRefs, ...(failedChecks.length ? { failedChecks } : {}), ...(factory ? { factory } : {}) },
      } }, board.revision)
    await assertBatchMaskPolicy(actor, scope, masks)
    return row
}

async function prepare(deps: DiffDependencies, actor: ReviewActor, runId: string, repoId: string,
  input: ReviewBatchRequest, signal?: AbortSignal) {
  return withReviewTransaction(deps.database, deps.membership, actor, runId, repoId,
    (tx, scope) => prepareAgentReviewInTransaction(tx, actor, scope, input), { signal })
}

export async function readAgentReviewBatch(deps: DiffDependencies, actor: ReviewActor, runId: string, repoId: string,
  batchId: string, signal?: AbortSignal): Promise<ReviewBatchReceipt> {
  return withReviewTransaction(deps.database, deps.membership, actor, runId, repoId, async (tx, scope) => {
    owner(actor, scope)
    const row = await readReviewBatch(tx, actor, scope, batchId)
    if (row.destination !== 'agent') throw new WorkspaceReviewError('workspace_review_unavailable')
    return batchReceipt(tx, scope, row)
  }, { signal })
}

function refusal(error: unknown): ReviewBatchReceipt['reason'] | undefined {
  if (error instanceof WorkspaceReviewError) return ['workspace_snapshot_outdated', 'workspace_review_anchor_invalid', 'workspace_review_conflict'].includes(error.code)
    ? 'source_changed' : error.code === 'workspace_review_github_forbidden' ? 'authorization_changed' : 'target_unavailable'
  if (error instanceof CodingWorkspaceError) return error.code === 'workspace_limit_exceeded' ? 'limit_exceeded'
    : error.code === 'workspace_version_conflict' ? 'source_changed'
      : ['workspace_not_found', 'workspace_path_unavailable'].includes(error.code) ? 'authorization_changed' : 'target_unavailable'
  if (error instanceof FactoryError || error instanceof ActionFailureError) return 'target_unavailable'
  return undefined
}

async function reject(deps: DiffDependencies, actor: ReviewActor, row: ReviewBatchRow, reason: ReviewBatchReceipt['reason'], signal?: AbortSignal) {
  return withReviewTransaction(deps.database, deps.membership, actor, row.input.runId, row.input.repoId, async (tx, scope) => {
    owner(actor, scope); await lockReviewBoard(tx, scope)
    const current = await readReviewBatch(tx, actor, scope, row.id)
    if (current.state !== 'prepared') return batchReceipt(tx, scope, current)
    return settleReviewBatch(tx, scope, current, 'rejected', null, reason)
  }, { signal })
}

/** One complete request joins the existing inbox or Factory queue. There is
 * no secondary dispatcher: queue/message and accepted receipt share COMMIT. */
export async function deliverAgentReview(deps: DiffDependencies, actor: ReviewActor, runId: string, repoId: string,
  raw: unknown, signal?: AbortSignal, guard?: (tx: PoolClient, scope: ReviewScope) => Promise<void>): Promise<ReviewBatchReceipt> {
  if (actor.credential.kind !== 'session') throw new WorkspaceReviewError('workspace_review_unavailable')
  const input = reviewBatchRequest.parse(raw)
  const requestSignal = AbortSignal.any([AbortSignal.timeout(25_000), ...(signal ? [signal] : [])])
  const row = await prepare(deps, actor, runId, repoId, input, requestSignal)
  requireLegacyReviewBatch(row)
  return deliverPreparedAgentReview(deps, actor, row, requestSignal, guard)
}

/** Only an existing, strictly verified v2 child enters the same effect owner.
 * The public legacy prepare endpoint continues to parse v1 requests only. */
export async function deliverNativeAgentReview(deps: DiffDependencies, actor: ReviewActor, runId: string, repoId: string,
  batchId: string, signal?: AbortSignal, guard?: (tx: PoolClient, scope: ReviewScope) => Promise<void>): Promise<ReviewBatchReceipt> {
  if (actor.credential.kind !== 'session') throw new WorkspaceReviewError('workspace_review_unavailable')
  const requestSignal = AbortSignal.any([AbortSignal.timeout(25_000), ...(signal ? [signal] : [])])
  const scope = await resolveReviewScope(deps.database, deps.membership, actor, runId, repoId)
  owner(actor, scope)
  const row = await readReviewBatch(deps.database, actor, scope, batchId)
  requireNativeReviewBatch(row)
  if (row.destination !== 'agent' || !row.input.agent) throw new WorkspaceReviewError('workspace_review_unavailable')
  return deliverPreparedAgentReview(deps, actor, row, requestSignal, guard)
}

async function deliverPreparedAgentReview(deps: DiffDependencies, actor: ReviewActor, row: ReviewBatchRow,
  requestSignal: AbortSignal, guard?: (tx: PoolClient, scope: ReviewScope) => Promise<void>): Promise<ReviewBatchReceipt> {
  const { runId, repoId } = row.input
  if (row.state !== 'prepared') return readAgentReviewBatch(deps, actor, runId, repoId, row.id, requestSignal)
  const scope = await resolveReviewScope(deps.database, deps.membership, actor, runId, repoId)
  owner(actor, scope)
  const snapshot = row.snapshotId !== null ? await readDiffSnapshot(deps.database, scope, row.snapshotId) : undefined
  const nativeRow = row.snapshotId === null ? row : undefined
  if (nativeRow) requireNativeReviewBatch(nativeRow)
  const headSha = snapshot?.revision.headSha ?? nativeRow?.input.source.reference.headSha
  const pull = snapshot?.pullRequest ?? nativeRow?.input.source.reference
  const sourceFactory = snapshot?.factory ?? nativeRow?.input.source.factory
  let wake: (() => Promise<void>) | undefined
  let receipt: ReviewBatchReceipt
  try {
    const witness = nativeRow ? await nativeReviewSourceWitness(deps, actor, scope, nativeRow, requestSignal)
      : await reviewSourceWitness(deps, actor, scope, snapshot!, requestSignal, row.input.agent?.factory)
    const transaction = () => withReviewTransaction(deps.database, deps.membership, actor, runId, repoId, async (tx, fresh, lease) => {
      owner(actor, fresh)
      await lockReviewBoard(tx, fresh)
      const current = await readReviewBatch(tx, actor, fresh, row.id)
      if (nativeRow) requireNativeReviewBatch(current)
      else requireLegacyReviewBatch(current)
      if (current.state !== 'prepared') return batchReceipt(tx, fresh, current)
      await guard?.(tx, fresh)
      if (!current.input.agent || live(fresh.status) !== live(scope.status)) throw outdated()
      const agent = current.input.agent
      const masks = await reviewMasks(actor, fresh)
      assertBatchSafe(current.input, masks)
      if ('proof' in witness && current.input.version === 2) {
        assertNativeFeedbackAnchors(current.input, witness.proof)
        await assertBatchMaskPolicy(actor, fresh, witness.proof.masks)
        await witness.proof.grant.verifyCredential!(tx)
        await assertNativeFeedbackAssociation(tx, fresh, current.input.source)
      } else if (snapshot) await freezeReviewComments(tx, actor, fresh, snapshot, current.input.commentIds, masks)
      else throw outdated()
      if ('checkpointId' in witness && witness.checkpointId && !(await tx.query(`SELECT 1 FROM coding_workspace_checkpoint_reviews
        WHERE "runId"=$1 AND "repoId"=$2 AND "snapshotId"=$3 AND reason IS NULL FOR SHARE`, [runId, repoId, witness.checkpointId])).rowCount) throw outdated()
      const task = await assertFeedbackFactory(tx, fresh, agent.factory)
      if (!task) throw new WorkspaceReviewError('workspace_review_unavailable')
      if (pull) {
        await tx.query(`SELECT "runId" FROM run_publications WHERE "runId"=ANY($1::uuid[]) AND "userId"=$2
          AND "issueId"=$3 AND "remoteKey"=$4 FOR SHARE`,
        [[runId, ...(sourceFactory ? [sourceFactory.producerRunId] : [])], actor.userId, fresh.taskId, fresh.identity.repositoryKey])
        const association = await associatedGitHubPull(tx, fresh)
        if (association.number !== pull.number
          || (sourceFactory && (association.factory?.candidateId !== sourceFactory.candidateId
            || association.factory?.producerRunId !== sourceFactory.producerRunId || association.factory?.sha !== sourceFactory.sha))) throw outdated()
      }
      let delivery: NonNullable<ReviewBatchReceipt['delivery']>
      const messageId = factoryEventId('workspace-review-message', current.id)
      const text = reviewDisplayText(agent)
      if (live(fresh.status)) {
        if (fresh.stopped || (await readRunChain(tx, actor.userId, runId))?.latestRunId !== runId) throw outdated()
        const grant = await authorizeBlueprintWorker(tx, { userId: actor.userId, workspaceId: actor.workspaceId, runId })
        if (grant?.stage !== 'execute' || grant.taskId !== task.id || grant.attemptId !== task.attemptId) throw outdated()
        const deviceId = await sendOwnedRunMessageInTransaction(drizzle(tx), actor.userId, { runId, text, messageId })
        wake = async () => { notifyDeviceWork(deviceId) }
        delivery = { kind: 'run_message', id: messageId, runId, ...(headSha ? { headSha } : {}) }
      } else {
        const runtime = factoryRuntimeForBot(task.botId)
        let target = task
        if (target.stage === 'execute' && target.status === 'running') target = (await runtime.store.apply(actor.userId,
          { taskId: target.id, revision: target.revision }, factoryEventId('workspace-review-finish', current.id),
          { action: 'finish', status: 'blocked', reason: 'The owner supplied review feedback after execution ended.', evidence: [], output: {} }, tx)).task
        const repaired = await runtime.store.apply(actor.userId, { taskId: target.id, revision: target.revision },
          factoryEventId('workspace-review-repair', current.id), { action: target.stage === 'execute' ? 'retry' : 'repair',
            reason: `Apply workspace review batch ${current.id}; preserve the original request and exact source.` }, tx)
        await tx.query('UPDATE factory_attempts SET output=output || $2::jsonb WHERE id=$1 AND "taskId"=$3',
          [repaired.task.attemptId, { workspaceReview: { batchId: current.id, fingerprint: current.fingerprint } }, repaired.task.id])
        wake = await automaticFactoryDispatch(deps.database)(tx, runtime.store, repaired.task, { id: runId }) ?? undefined
        const { rows: [queued] } = await querySql<{ runId: string }>(tx, sql`SELECT a."runId" FROM factory_attempts a
          JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=${actor.userId} AND r."issueId"=${fresh.taskId}
          WHERE a.id=${repaired.task.attemptId} AND a."taskId"=${repaired.task.id} AND r.status='queued' AND r."agentDefinition"->'workspaceReview'->>'batchId'=${current.id}`)
        if (!queued || !wake) throw new WorkspaceReviewError('workspace_review_unavailable')
        delivery = { kind: 'factory_repair', id: repaired.task.attemptId, runId: queued.runId,
          ...(headSha ? { headSha } : {}) }
      }
      if (delivery.kind !== 'run_message') {
        // The complete request is already in the child's frozen input. This
        // existing thread row displays the owner's turn and is never sent to
        // the worker a second time. It commits with queue and batch receipt.
        await querySql(tx, sql`INSERT INTO ${runMessages} (id,"runId","userId",text,origin,"mailboxWakeDepth","deliveredAt")
          VALUES (${messageId},${delivery.runId},${actor.userId},${text},'owner',-1,clock_timestamp())`)
        await runChanged(tx, delivery.runId!)
      }
      delivery.messageId = messageId
      await assertBatchMaskPolicy(actor, fresh, masks)
      await lease.check()
      return settleReviewBatch(tx, fresh, current, 'accepted', delivery)
    }, { signal: requestSignal, runLock: 'update', ...(witness.live ? { live: witness.live } : {}),
      beforeRunLock: tx => lockReviewFeedbackTarget(tx, scope), transaction: {
        begin: beginFactoryTransaction,
        commit: (tx, workspace) => commitFactoryTransaction(tx, { ownerId: actor.userId, workspaceId: actor.workspaceId,
          check: async () => { requestSignal.throwIfAborted(); await workspace.query('SELECT 1') } }),
        rollback: rollbackFactoryTransaction, finish: forgetFactoryTransaction,
      } })
    // The Workspace/resource lease must precede the APP transaction. The Factory
    // store and the ordinary continuation borrow that live lease when they
    // queue the child Run; queueCloudRun refuses an inverted checkout on an
    // open APP transaction.
    receipt = await withProjectResourceLease({ id: actor.userId, [tokenWorkspace]: actor.workspaceId }, actor.workspaceId, transaction)
  } catch (error) {
    const reason = refusal(error)
    if (reason && !requestSignal.aborted) return reject(deps, actor, row, reason, requestSignal)
    throw new WorkspaceReviewError('workspace_review_delivery_uncertain', { cause: error })
  }
  await wake?.()
  return receipt
}

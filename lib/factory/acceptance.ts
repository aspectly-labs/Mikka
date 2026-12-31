import { recordBoardCompletion } from '../tenant-data/factory-board'
import { readAcceptedIssueStart } from '../tenant-data/factory-progress'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { withFactoryTransaction } from './transaction'
import { bindingSchema, FactoryError, type FactoryActor, type FactoryBinding } from './approval-contract'
import type { FactoryApprovalStore, FactoryAuthorize, FactoryTask } from './approval-dependencies'
import { factoryBinding } from './contract'
import { approvalEvidence, blockFactoryApprovalWithoutEvidence, digest } from './evidence'
import { issueListChanged } from '../live/lists';
import { documentChanged } from '../live/panels';
import { issueRelationsChanged } from '../live/issue-detail';
import { userActor } from '../activity-actor';
import { advanceIssueStatus } from '../task-status-advance';
import { reviewSessionsRevoked } from '../coding-workspace/review-sessions';
const decisionRequest = z.object({ binding: bindingSchema, eventId: z.uuid() }).strict();

type DeliveryAcceptance = { status: 'accepted'; acceptanceId: string; binding: FactoryBinding };

function fail(code: string): never { throw new FactoryError(code) }

/** A real browser-session acceptance of a report or no-repository deliverable. */
export async function acceptedDeliverableFor(tx: PoolClient, task: FactoryTask, acceptanceId: unknown) {
  if (typeof acceptanceId !== 'string' || !z.uuid().safeParse(acceptanceId).success) return false;
  const { rowCount } = await tx.query(`SELECT 1 FROM factory_deliverable_acceptances a JOIN factory_candidates c ON c.id=a."candidateId" AND c."taskId"=a."taskId"
    WHERE a.id=$1 AND a."taskId"=$2 AND a."candidateId"=$3 AND a."userId"=$4 AND c.kind IN ('report','deliverable')`, [acceptanceId, task.id, task.candidateId, task.userId]);
  return rowCount === 1;
}

export async function completeFactoryIssue(tx: PoolClient, task: FactoryTask, since: Date | string, actor?: FactoryActor) {
  if (await advanceIssueStatus(tx, { issueId: task.issueId, to: 'done', since,
    source: 'factory-acceptance', actor: actor && userActor(actor.userId) })) {
    await recordBoardCompletion(tx, task)
    await boardStatusChanged(tx, task.issueId)
  }
}

export async function boardStatusChanged(tx: PoolClient, issueId: string) {
  reviewSessionsRevoked(tx, { taskId: issueId }, 'task_changed')
  await issueListChanged(tx, issueId)
  await documentChanged(tx, issueId)
  await issueRelationsChanged(tx, [issueId])
}

// Both human operations lock the same active request. Accepting a local
// result has no GitHub dependency and can never trigger a merge.
export function createAcceptance(pool: Pool, authorize: FactoryAuthorize, store: FactoryApprovalStore) {
  function decision(actor: FactoryActor, input: unknown) {
    const parsed = decisionRequest.safeParse(input);
    if (!parsed.success) fail("factoryInvalid");
    if (!actor?.userId || !actor.sessionId) fail("factoryHumanRequired");
    return parsed.data;
  }

  async function lockDecision(tx: PoolClient, actor: FactoryActor, binding: FactoryBinding, operation: 'accept' | 'merge') {
    // Serialize with new requests before touching either receipt ledger.
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify([actor.userId, binding.issueId])]);
    const task = await store.lockTask(tx, actor.userId, binding.taskId);
    if (!task || !(await authorize(actor.userId, task.issueId, tx))) fail("factoryNotFound");
    const { rows: live } = await tx.query(`SELECT id FROM "session" WHERE id=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp() FOR SHARE`, [actor.sessionId, actor.userId]);
    if (!live.length) fail("factoryHumanRequired");
    if (task.issueId !== binding.issueId || task.candidateId !== binding.candidateId) fail("factoryStale");
    const { rows: [candidate] } = await tx.query('SELECT kind FROM factory_candidates WHERE id=$1 AND "taskId"=$2 FOR SHARE', [task.candidateId, task.id]);
    if (operation === 'accept' ? !['report', 'deliverable'].includes(candidate?.kind) : candidate?.kind !== 'repository')
      fail("factoryTransition");
    return task;
  }

  function approvalRefusal(tx: PoolClient, task: FactoryTask, req: z.infer<typeof decisionRequest>) {
    if (digest(factoryBinding(task)) !== digest(req.binding)) fail("factoryStale");
    if (task.stage !== "approval" || !["pending", "waiting"].includes(task.status)) fail("factoryTransition");
    return blockFactoryApprovalWithoutEvidence(tx, task, store, req.eventId);
  }

  return {
    decision,
    lockDecision,
    approvalRefusal,
    /** Acceptance records the owner's decision locally. It cannot call GitHub. */
    async accept(actor: FactoryActor, input: unknown): Promise<DeliveryAcceptance> {
      const req = decision(actor, input);
      const result = await withFactoryTransaction(pool, async (tx) => {
        const task = await lockDecision(tx, actor, req.binding, 'accept');
        const { rows: [prior] } = await tx.query('SELECT id FROM factory_deliverable_acceptances WHERE "taskId"=$1 AND "candidateId"=$2 AND "userId"=$3 AND "eventId"=$4', [task.id, task.candidateId, actor.userId, req.eventId]);
        if (prior) return { acceptanceId: prior.id as string, task };
        const refusal = await approvalRefusal(tx, task, req);
        if (refusal) return refusal;
        const evidence = await approvalEvidence(tx, task);
        const acceptanceId = randomUUID();
        await tx.query('INSERT INTO factory_deliverable_acceptances (id,"taskId","candidateId","userId","sessionId","eventId") VALUES ($1,$2,$3,$4,$5,$6)', [acceptanceId, task.id, task.candidateId, actor.userId, actor.sessionId, req.eventId]);
        const accepted = await store.apply(actor.userId, factoryBinding(task), req.eventId, {
          action: 'finish', status: 'passed', reason: 'The person accepted the delivery', evidence: evidence.evidence,
          output: { deliverableAcceptanceId: acceptanceId },
        }, tx);
        const since = await readAcceptedIssueStart(tx, accepted.task);
        if (since) await completeFactoryIssue(tx, accepted.task, since, actor);
        return { acceptanceId, task: accepted.task };
      });
      if (result instanceof FactoryError) throw result;
      return { status: 'accepted', acceptanceId: result.acceptanceId, binding: factoryBinding(result.task) };
    },
  }
}

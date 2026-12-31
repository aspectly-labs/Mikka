import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { FactoryHuman } from './approval-contract';
import { requiresSpecApproval } from './flow'
import { factoryBinding, FactoryError, revisionBindingSchema } from './contract';
import { factoryEventId } from './event-id';
import type { createFactoryStore, FactoryCompletionDispatch } from './store';
import { readFactorySpecEvidence } from './spec-evidence';
import { digest } from '../agent-kit/definition';
import { factorySpecRevisionRequest, reviseSpecification, revisionId } from './spec-revision';
import { withFactoryTransaction } from './transaction';

export const factorySpecApprovalRequest = z.object({ binding: revisionBindingSchema, eventId: z.uuid(), specificationDigest: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const decision = z.union([factorySpecApprovalRequest, factorySpecRevisionRequest]);
/** Host-only actor, installed solely on the browser approval route. */
export function createFactorySpecApproval(pool: Pool, store: ReturnType<typeof createFactoryStore>, dispatch?: FactoryCompletionDispatch) {
  return async (actor: FactoryHuman, raw: unknown) => {
    if (!actor.userId || !actor.sessionId) throw new FactoryError('factoryHumanRequired');
    const parsed = decision.safeParse(raw);
    if (!parsed.success) throw new FactoryError('factoryInvalid');
    const input = parsed.data;
    const { result, start } = await withFactoryTransaction(pool, async tx => {
      const task = await store.lockTask(tx, actor.userId, input.binding.taskId);
      const { rows: [prior] } = await tx.query(`SELECT 'approve' AS action,revision,result,specification->>'digest' AS digest
          FROM factory_spec_approvals WHERE "taskId"=$1 AND "eventId"=$2
        UNION ALL SELECT 'revise',NULL,result,request->>'digest' FROM factory_events
          WHERE "taskId"=$1 AND "eventId"=$3 AND request->>'kind'='spec_revision'`,
        [task.id, input.eventId, revisionId(input.eventId)]);
      if (prior) {
        const same = 'feedback' in input
          ? prior.action === 'revise' && prior.digest === digest(input)
          : prior.action === 'approve' && prior.revision === input.binding.revision && prior.digest === input.specificationDigest;
        if (!same) throw new FactoryError('factoryReplayMismatch');
        return { result: { ...prior.result, replayed: true }, start: undefined };
      }
      if (task.revision !== input.binding.revision) throw new FactoryError('factoryStale');
      if (!requiresSpecApproval(task) || task.status !== 'passed') throw new FactoryError('factoryTransition');
      const evidence = await readFactorySpecEvidence(tx, task, 'approval');
      if (!evidence || (!evidence.plan.digest && !('feedback' in input))) throw new FactoryError('factoryEvidenceRequired');
      if (evidence.plan.digest !== input.specificationDigest) throw new FactoryError('factoryStale');
      if ('feedback' in input) return reviseSpecification(tx, store, task, input, evidence.plan, dispatch);
      await tx.query('INSERT INTO factory_spec_approvals ("taskId","attemptId","sourceEventId","eventId","userId","sessionDigest",revision,specification) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [task.id, task.attemptId, task.sourceEventId, input.eventId, actor.userId, createHash('sha256').update(actor.sessionId).digest('hex'), task.revision, JSON.stringify(evidence.plan)]);
      const next = await store.apply(actor.userId, factoryBinding(task), factoryEventId('spec-approved', input.eventId),
        { action: 'advance', stage: 'execute', reason: 'The person approved the completed specification' }, tx);
      const start = (await dispatch?.(tx, store, next.task, { id: evidence.plan.runId })) ?? undefined;
      const current = await store.readTask(tx, actor.userId, task.id);
      const result = { binding: factoryBinding(current), stage: 'implement' as const, replayed: false };
      await tx.query('UPDATE factory_spec_approvals SET result=$2 WHERE "attemptId"=$1', [task.attemptId, JSON.stringify(result)]);
      return { result, start };
    });
    if (start) await start();
    return result;
  };
}

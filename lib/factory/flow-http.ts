import { z } from 'zod';
import type { Pool } from 'pg';
import type { FactoryHuman } from './approval-contract';
import { FactoryError } from './contract';
import { factoryWriteOriginAllowed } from './http';
import { AgentProfileError } from './agent-profile-definition';
import type { createFactoryStore } from './store';
import { readFactoryFlow } from './public-flow';
import { publicFactorySpecification } from './spec-evidence';
import { factorySpecApprovalRequest, type createFactorySpecApproval } from './spec-approval';
import { factorySpecRevisionRequest } from './spec-revision';

const planDecision = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('approve_spec'), input: factorySpecApprovalRequest }),
  z.strictObject({ operation: z.literal('revise_spec'), input: factorySpecRevisionRequest }),
]);

export async function handleFactoryFlow(pool: Pool, store: ReturnType<typeof createFactoryStore>, approveSpec: ReturnType<typeof createFactorySpecApproval>, req: {
  actor: FactoryHuman | null; authorization: string | null; method: string; taskId: string; origin: string | null; url: string; body?: unknown;
}) {
  if (!req.actor || req.authorization) return { status: 401, body: { error: 'factoryHumanRequired' } };
  if (!z.uuid().safeParse(req.taskId).success) return { status: 404, body: { error: 'factoryNotFound' } };
  if (!['GET','POST'].includes(req.method)) return { status: 405, body: { error: 'methodNotAllowed' } };
  if (req.method === 'POST' && !factoryWriteOriginAllowed(req)) return { status: 403, body: { error: 'originRejected' } };
  try {
    if (req.method === 'POST') {
      const parsed = planDecision.safeParse(req.body);
      if (!parsed.success || parsed.data.input.binding.taskId !== req.taskId) return { status: 422, body: { error: 'factoryInvalid' } };
      return { status: 200, body: await approveSpec(req.actor,parsed.data.input) };
    }
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const task = await store.readFlowTask(tx,req.actor.userId,req.taskId);
      const flow = await readFactoryFlow(tx,task);
      const specification = task.issueId && flow.needsYou?.kind === 'spec_review'
        ? await publicFactorySpecification(tx, task) : null;
      await tx.query('COMMIT');
      return { status: 200, body: specification ? { ...flow, specification } : flow };
    } catch (error) { await tx.query('ROLLBACK'); throw error; }
    finally { tx.release(); }
  } catch (error) {
    if (error instanceof AgentProfileError) return { status:error.status, body:{error:error.code,...(error.detail ? {detail:error.detail} : {})} };
    if (!(error instanceof FactoryError)) throw error;
    return { status: error.code === 'factoryNotFound' ? 404 : error.code === 'factoryInvalid' ? 422 : 409, body: { error: error.code, ...(error.detail ? { detail: error.detail } : {}) } };
  }
}

import type { RunInputBlock } from '@mikka/protocol/device'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { digest } from '../agent-kit/definition'
import { withDatabaseClient } from '../db'
import { secretMaskerFor } from '../secrets/runtime'
import { factoryBinding, FactoryError, revisionBindingSchema } from './contract'
import { factoryEventId } from './event-id'
import { maskFactoryNote } from './note-mask'
import { readFactorySpecEvidence } from './spec-evidence'
import type { createFactoryStore, FactoryCompletionDispatch, FactoryTask } from './store'

export const factorySpecRevisionRequest = z.strictObject({
  binding: revisionBindingSchema, eventId: z.uuid(), runId: z.uuid(),
  specificationDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  feedback: z.string().trim().min(1).max(2_000),
})

type Input = z.infer<typeof factorySpecRevisionRequest>
type Draft = NonNullable<Awaited<ReturnType<typeof readFactorySpecEvidence>>>['plan']

/** A rejected plan is reference material for its author only. The current
 * feedback is delivered once by the ordinary note / native follow-up path. */
export async function planningRevisionInput(tx: Pick<PoolClient, 'query'>, task: FactoryTask): Promise<RunInputBlock[]> {
  const { rows: [draft] } = await tx.query<{ plan: Draft }>(`SELECT request->'plan' AS plan FROM factory_events
    WHERE "taskId"=$1 AND request->>'kind'='spec_revision' AND request->>'attemptId'=$2
      AND request->>'sourceEventId'=$3`, [task.id, task.attemptId, task.sourceEventId])
  if (!draft) return []
  const { title, summary, sections, criteria } = draft.plan
  const blocks: RunInputBlock[] = [
    { kind: 'instructions', text: 'Revise the previous draft with the owner’s feedback. Return the complete updated plan for approval. Do not implement it.' },
    { kind: 'plan', text: JSON.stringify({ title, summary }) },
  ]
  for (const section of sections) blocks.push({ kind: 'plan', text: JSON.stringify({ section }) })
  for (const group of criteria) blocks.push({ kind: 'plan', text: JSON.stringify({ criteria: group }) })
  return blocks
}

export function revisionId(eventId: string) {
  return factoryEventId('spec-revision', eventId)
}

/** Task lock, original plan and fresh human session have been checked.
 * Commit the feedback and its dispatch together, or leave the draft pending. */
export async function reviseSpecification(tx: PoolClient, store: ReturnType<typeof createFactoryStore>,
  task: FactoryTask, input: Input, plan: Draft, dispatch?: FactoryCompletionDispatch) {
  if (!dispatch) throw new FactoryError('factoryTransitionUnavailable')
  if (input.runId !== plan.runId) throw new FactoryError('factoryStale')
  const mask = await withDatabaseClient(tx, () => secretMaskerFor({ workspaceId: task.workspaceId, ownerId: task.userId }))
  const feedback = maskFactoryNote(input.feedback, mask)
  const { task: next } = await store.apply(task.userId, factoryBinding(task), factoryEventId('spec-returned', input.eventId),
    { action: 'revise_spec', runId: plan.runId }, tx)
  const id = revisionId(input.eventId)
  await tx.query(`INSERT INTO factory_events("taskId","eventId",request,result) VALUES($1,$2,$3,'{}')`,
    [task.id, id, JSON.stringify({ kind: 'spec_revision', digest: digest(input), sourceEventId: task.sourceEventId,
      attemptId: next.attemptId, feedback, plan })])
  const start = await dispatch(tx, store, next, { id: plan.runId, kind: 'spec_revision', feedback })
  const current = await store.readTask(tx, task.userId, task.id)
  if (!start || current.stage !== 'spec' || current.status !== 'running' || current.attemptId !== next.attemptId)
    throw new FactoryError('factoryRunMismatch')
  const result = { binding: factoryBinding(current), stage: 'spec' as const, replayed: false }
  await tx.query('UPDATE factory_events SET result=$3 WHERE "taskId"=$1 AND "eventId"=$2',
    [task.id, id, JSON.stringify(result)])
  return { result, start }
}

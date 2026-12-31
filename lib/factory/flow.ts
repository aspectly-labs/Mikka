import type { PoolClient } from 'pg'
import { FactoryError, factoryOutcome } from './contract'
import { evaluateBlueprintNextStage, stageRequiresGate } from './blueprint-engine'
import { CORE_FACTORY_BLUEPRINT } from './blueprint-spec'
import type { FactoryTask } from './store'

/** A submitted review and an occupied review are different facts. Waiting
 * or blocked work keeps its lease protections but cannot skip a future check.
 * A repair may close a finding once, only for the same owner request. @internal */
export async function factoryReviewPerformed(tx: Pick<PoolClient, 'query'>, task: Pick<FactoryTask, 'id'>) {
  const { rows: [row] } = await tx.query(`SELECT EXISTS(
    SELECT 1 FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId"
    WHERE t.id=$1 AND a.stage='review' AND a."runId" IS NOT NULL
      AND a.output->>'requestEpoch'=t."sourceEventId"::text
      AND (a.status='passed' OR (a.status='failed'
        AND a.output#>>'{completion,reviewVerdict}'='changes_requested'
        AND a.output#>>'{completion,trustedFailureProvenance}'='true'))
    ) AS reviewed`, [task.id])
  return row?.reviewed === true
}

export async function activeOrReportedReview(tx: Pick<PoolClient,'query'>, task: Pick<FactoryTask,'id'>) {
  const { rows: [row] } = await tx.query(`SELECT EXISTS(
    SELECT 1 FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId"
    WHERE t.id=$1 AND a.stage='review' AND a."runId" IS NOT NULL
      AND a.output->>'requestEpoch'=t."sourceEventId"::text
      AND a.status IN ('passed','failed','blocked','waiting','running')
    ) AS occupied`, [task.id])
  return row?.occupied === true
}

type RoutedTask = Pick<FactoryTask, 'stage' | 'route'>

export function requiresSpecApproval(task: RoutedTask) {
  return stageRequiresGate(CORE_FACTORY_BLUEPRINT, task.stage, factoryOutcome(task)) === 'spec_approval'
}

/** Repair eligibility and custody are checked under the task lock. */
export function factoryRepairTransition(task: RoutedTask) {
  if (factoryOutcome(task) === 'answer') throw new FactoryError('factoryTransition')
  const repair = evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
    currentInternalStage: task.stage, outcome: factoryOutcome(task), repair: true,
  })
  if (repair.nextInternalStage !== 'execute') throw new FactoryError('factoryTransition')
  return repair
}

type CurrentTask = Pick<FactoryTask, 'id' | 'stage' | 'route'>

export async function factoryTransition(tx: Pick<PoolClient, 'query'>, task: CurrentTask) {
  const outcome = factoryOutcome(task)
  const reviewed = outcome !== 'answer' && task.stage === 'execute' && await factoryReviewPerformed(tx, task)
  return evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
    currentInternalStage: task.stage,
    outcome,
    reviewed,
  })
}

export async function factoryNextStage(tx: Pick<PoolClient, 'query'>, task: CurrentTask) {
  return (await factoryTransition(tx, task)).nextInternalStage
}

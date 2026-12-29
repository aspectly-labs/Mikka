import type { PoolClient } from 'pg'
import { FactoryError, factoryOutcome } from './contract'
import { evaluateBlueprintNextStage, stageRequiresGate } from './blueprint-engine'
import { CORE_FACTORY_BLUEPRINT } from './blueprint-spec'
import type { FactoryTask } from './store'

/** The task lock serializes this read with every review/repair transition.
 * A question continuation remains the same review; an unstarted pending check
 * does not consume it. History is task-wide, even after a new owner request. */
export async function factoryReviewPerformed(tx: Pick<PoolClient, 'query'>, task: Pick<FactoryTask, 'id'>): Promise<boolean> {
  const { rows: [row] } = await tx.query(`SELECT EXISTS(SELECT 1 FROM factory_attempts
    WHERE "taskId"=$1 AND stage='review' AND "runId" IS NOT NULL
      AND status IN ('passed','failed','blocked','waiting')) AS reviewed`, [task.id])
  return row?.reviewed === true
}

type RoutedTask = Pick<FactoryTask, 'stage' | 'route'>

export function requiresSpecApproval(task: RoutedTask) {
  return stageRequiresGate(CORE_FACTORY_BLUEPRINT, task.stage, factoryOutcome(task)) === 'spec_approval'
}

/** Repair eligibility and custody are checked under the task lock. */
export function factoryRepairStage(task: RoutedTask) {
  if (factoryOutcome(task) === 'answer') throw new FactoryError('factoryTransition')
  const repair = evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
    currentInternalStage: task.stage, outcome: factoryOutcome(task), repair: true,
  })
  if (repair.nextInternalStage !== 'execute') throw new FactoryError('factoryTransition')
  return repair.nextInternalStage
}

export async function factoryNextStage(tx: Pick<PoolClient, 'query'>, task: Pick<FactoryTask, 'id' | 'stage' | 'route'>) {
  const outcome = factoryOutcome(task)
  const reviewed = outcome !== 'answer' && task.stage === 'execute' && await factoryReviewPerformed(tx, task)
  return evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
    currentInternalStage: task.stage,
    outcome,
    reviewed,
  }).nextInternalStage
}

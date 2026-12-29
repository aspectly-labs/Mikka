import type { PoolClient } from 'pg'
import { FactoryError, factoryFlowVersion, factoryOutcome } from './contract'
import { evaluateBlueprintNextStage, resolveTaskBlueprint } from './blueprint-engine'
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

/** The caller has already checked the repair budget, custody and mutable status.
 * Legacy verification and explicit owner interventions are separate recovery actions. */
export function factoryRepairStage(task: Pick<FactoryTask, 'stage' | 'route'>) {
  if (task.stage === 'review' && factoryFlowVersion(task) === 2) {
    const repair = evaluateBlueprintNextStage(resolveTaskBlueprint(task), {
      currentInternalStage: task.stage, outcome: factoryOutcome(task), repair: true,
    })
    if (repair.nextInternalStage !== 'execute') throw new FactoryError('factoryTransition')
    return repair.nextInternalStage
  }
  return 'execute' as const
}

export async function factoryNextStage(tx: Pick<PoolClient, 'query'>, task: Pick<FactoryTask, 'id' | 'stage' | 'route'>) {
  const flowVersion = factoryFlowVersion(task)
  const outcome = factoryOutcome(task)
  const reviewed = flowVersion === 2 && outcome !== 'answer' && task.stage === 'execute' && await factoryReviewPerformed(tx, task)
  const blueprint = resolveTaskBlueprint(task)
  return evaluateBlueprintNextStage(blueprint, {
    currentInternalStage: task.stage,
    outcome,
    reviewed,
  }).nextInternalStage
}

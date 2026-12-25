import { ComputerError } from '@/lib/computer/store'
import type { Pool, PoolClient } from 'pg'
import type { NativePlannerApproval } from '../factory/approved-native-handoff'

type PlannerCustody = { sandboxId: string; operationId: string; epoch: number; workerLeaseId: string }

/** Plain private Workflow step result; an added retry may resume only this VM. */
export type PausedPlannerReuse = Readonly<PlannerCustody & {
  predecessorRunId: string; targetRunId: string; issueId: string; targetOperationId: string
  deviceId: string; repoId: string; approval: NativePlannerApproval
}>

export type PausedPlannerStartup = { reuse: PausedPlannerReuse; park: (pool: Pool, actor: { userId: string; workspaceId: string },
  sourceId: string, targetId: string, client: PoolClient) => Promise<unknown> }

export class PausedPlannerReuseUnavailable extends ComputerError {
  constructor() { super(409, 'Approved planner machine changed before handoff') }
}

/** A caller-owned compatible park must yield to an exact live worker lease. */
export class PausedPredecessorMaintenance extends ComputerError {
  constructor(readonly predecessorRunId: string, readonly retryAt: number,
    readonly fence: PlannerCustody) {
    super(409, 'Only an idle unclaimed thread can pause; an active run keeps its lease')
  }
}

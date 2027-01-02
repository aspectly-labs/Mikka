import type { PoolClient } from 'pg'
import { AgentProfileError } from './agent-profile-definition'
import type { FactoryExecutionEnvelope } from './execution-envelope'
import { factoryNextStage } from './flow'
import type { FactoryTask } from './store'
import { readOwnedBotSettings } from '../bot-settings-store'
import { stageWorkerId, workerPreferences } from './worker-route'

// A local review can only attest to the candidate on its producer's device.
// Compare the actual checkout to the saved reviewer. No account, harness or
// machine is selected here. configureFactoryCheck still verifies the evidence.
export async function assertReviewDevice(
  tx: Pick<PoolClient, 'query'>,
  task: Pick<FactoryTask, 'id' | 'userId' | 'workspaceId' | 'stage' | 'route'> & { botId?: string | null },
  deviceRepoId: string,
  authority: { readOnly: boolean; envelope?: FactoryExecutionEnvelope },
) {
  if (task.stage !== 'execute' || authority.readOnly || authority.envelope?.skipsReviewAndApproval ||
      !task.workspaceId || await factoryNextStage(tx, task) !== 'review') return

  const scope = { ownerId: task.userId, workspaceId: task.workspaceId }
  const reviewerId = task.botId
    ? (await readOwnedBotSettings(tx, scope, task.botId))?.defaultReviewerId ?? null
    : null
  const id = stageWorkerId('review', reviewerId)
  if (!id) return
  const reviewer = (await workerPreferences(tx, scope, id)).get(id)?.routing
  if (reviewer?.place !== 'device') return

  const { rows: [repo] } = await tx.query<{ deviceId: string }>(
    'SELECT "deviceId" FROM device_repos WHERE id=$1 AND "userId"=$2',
    [deviceRepoId, task.userId],
  )
  if (repo && repo.deviceId !== reviewer.deviceId) throw new AgentProfileError('executionReviewDeviceMismatch')
}

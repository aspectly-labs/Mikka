import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { readOwnedBotSettings } from '@/lib/bot-settings-store'
import { FactoryError } from '@/lib/factory/contract'
import { factoryTaskNeedsSpec } from '@/lib/factory/task-dispatch'
import { foremanDelegation } from '@/lib/factory/foreman-decision'
import { workerChoice } from '@/lib/factory/worker-route'
import type { ThreadReplacement } from '@/lib/thread-dispatch'

export function taskEntryStage(needsSpec?: boolean) {
  return foremanDelegation({ outcome: 'detect', needsSpec: !!needsSpec }).stage
}

/** Only the implementer slot accepts a custom profile. A selected profile
 * takes precedence over the Bot default. Neither supplies planner instructions. */
export async function assignedTaskWorker(client: Pool | PoolClient,
  scope: { ownerId: string; workspaceId: string; botId: string | null }, stage: string, requested?: string) {
  const bot = scope.botId ? await readOwnedBotSettings(client, scope, scope.botId) : null
  if (scope.botId && !bot) throw new FactoryError('factoryNotFound')
  const profileId = stage === 'execute' ? requested ?? bot?.defaultProfileId ?? undefined : undefined
  const worker = await workerChoice(client, scope, stage, profileId)
  return { profileId, defaultAgent: bot?.defaultAgent, worker }
}

/** Resolve only after receipt replay and selection of a fresh thread. A saved
 * Worker supplies the Agent before tool defaults, model checks or placement.
 * The dispatch resolver rechecks availability and exact effort at admission. */
export async function initialTaskWorker(pool: Pool, scope: { ownerId: string; workspaceId: string; botId: string },
  input: { issueId: string; profileId?: string; needsSpec?: boolean }, replacement?: ThreadReplacement) {
  const needsSpec = await factoryTaskNeedsSpec(pool, scope.ownerId, {
    issueId: input.issueId, botId: scope.botId, needsSpec: input.needsSpec, replacement,
  })
  const stage = taskEntryStage(needsSpec)
  const { worker, profileId, defaultAgent } = await assignedTaskWorker(pool, scope, stage, input.profileId)
  return { needsSpec, stage, profileId, defaultAgent,
    asked: worker && { harness: worker.harness, model: worker.model.id }, model: worker?.model }
}

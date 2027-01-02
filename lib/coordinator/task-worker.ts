import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { readOwnedBotSettings } from '@/lib/bot-settings-store'
import { AgentProfileError } from '@/lib/factory/agent-profile-definition'
import { FactoryError } from '@/lib/factory/contract'
import { factoryTaskNeedsSpec } from '@/lib/factory/task-dispatch'
import { foremanDelegation } from '@/lib/factory/foreman-decision'
import { workerChoice } from '@/lib/factory/worker-route'

export function taskEntryStage(needsSpec?: boolean) {
  return foremanDelegation({ outcome: 'detect', needsSpec: !!needsSpec }).stage
}

/** A role may only inherit the Bot's assignment for that same role. */
export async function assignedTaskWorker(client: Pool | PoolClient,
  scope: { ownerId: string; workspaceId: string; botId: string | null }, stage: string, requested?: string) {
  const bot = scope.botId ? await readOwnedBotSettings(client, scope, scope.botId) : null
  if (scope.botId && !bot) throw new FactoryError('factoryNotFound')
  const profileId = stage === 'spec' ? requested ?? bot?.defaultPlannerId ?? undefined
    : stage === 'execute' ? requested ?? bot?.defaultProfileId ?? undefined
    : stage === 'review' ? requested ?? bot?.defaultReviewerId ?? undefined : undefined
  const worker = await workerChoice(client, scope, stage, profileId)
  return { profileId, defaultAgent: bot?.defaultAgent, worker }
}

/** Resolve only after receipt replay and selection of a fresh thread. A saved
 * Worker supplies the Agent before tool defaults, model checks or placement.
 * The dispatch resolver rechecks availability and exact effort at admission. */
export async function initialTaskWorker(pool: Pool, scope: { ownerId: string; workspaceId: string; botId: string },
  input: { issueId: string; profileId?: string; plannerId?: string; needsSpec?: boolean }) {
  const needsSpec = await factoryTaskNeedsSpec(pool, scope.ownerId, {
    issueId: input.issueId, botId: scope.botId, needsSpec: input.needsSpec,
  })
  const stage = taskEntryStage(needsSpec)
  if (input.plannerId && stage !== 'spec') throw new AgentProfileError('agentProfilePinConflict')
  const { worker, profileId, defaultAgent } = await assignedTaskWorker(pool, scope, stage,
    stage === 'spec' ? input.plannerId : input.profileId)
  return { needsSpec, stage, profileId, defaultAgent, machine:worker?.machine,
    asked: worker && { harness: worker.harness, model: worker.model.id }, model: worker?.model }
}

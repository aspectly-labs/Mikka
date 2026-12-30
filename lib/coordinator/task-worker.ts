import 'server-only'
import type { Pool } from 'pg'
import { factoryTaskNeedsSpec } from '@/lib/factory/task-dispatch'
import { workerChoice } from '@/lib/factory/worker-route'
import type { ThreadReplacement } from '@/lib/thread-dispatch'

/** Resolve only after receipt replay and selection of a fresh thread. A saved
 * Worker supplies the Agent before tool defaults, model checks or placement.
 * The dispatch resolver rechecks availability and exact effort at admission. */
export async function initialTaskWorker(pool: Pool, scope: { ownerId: string; workspaceId: string; botId: string },
  input: { issueId: string; profileId?: string; needsSpec?: boolean }, replacement?: ThreadReplacement) {
  const needsSpec = await factoryTaskNeedsSpec(pool, scope.ownerId, {
    issueId: input.issueId, botId: scope.botId, needsSpec: input.needsSpec, replacement,
  })
  const stage = needsSpec ? 'spec' : 'execute'
  const worker = await workerChoice(pool, scope, stage, input.profileId)
  return { needsSpec, stage, asked: worker && { harness: worker.harness, model: worker.model.id }, model: worker?.model }
}

import 'server-only'
import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { agentRuns } from '../db/schema'
import { pgStatement } from '../tenant-data/pg-statement'
import { ActionFailureError } from '../action-error'
import { pool, withDatabaseClient } from '../db'
import { acceptLocalRun } from '../run-admission-store'
import { FactoryError } from './contract'
import { queueFactoryTask } from './task-dispatch'

type Admission = Parameters<typeof acceptLocalRun>[0]
type Accepted = Awaited<ReturnType<typeof acceptLocalRun>>

/** Share the Factory transaction with the local admission writer, including
 * its repository, credential and idempotency checks. Benchmark runs inherit
 * their source's settings, never its authority to start a worker. */
export async function queueLocalFactoryEntry(input: Admission, workspaceId: string, note?: string, existing?: PoolClient): Promise<Accepted> {
  const { userId, issueId, botId, agentId, deviceRepoId, definition } = input
  const sourceEventId = input.continuation ? undefined : input.requestEventId
  const previousRunId = input.continuation ? undefined : input.profileSourceRunId
  const key = input.dispatch?.requestKey ?? (sourceEventId && `local:${sourceEventId}`)
  let accepted: Accepted | undefined
  try {
    const result = await queueFactoryTask(pool, userId, {
      issueId, botId, agentId, deviceRepoId, key, note, sourceEventId, previousRunId,
      readOnly: definition.readOnly, independent: previousRunId ? undefined : true,
      selection: [definition.model, definition.apiKey?.keyId, definition.subscription?.bindingId, definition.readOnly,
        input.sourceRunId, input.refreshTaskEnvironment],
      queue: async (tx, _user, _request, _bot, context) => {
        accepted = await withDatabaseClient(tx, () => acceptLocalRun({ ...input, factoryContext: context }, tx))
        // A pre-Blueprint row cannot be retroactively adopted as a new dispatch.
        if (accepted.runId !== input.id) throw new ActionFailureError('runDispatchKeyConflict')
        return accepted
      },
    }, existing ? { client: existing } : undefined)
    if (accepted) return accepted
    // The Factory host receipt already exists. Revalidate the local replay
    // without allowing it to create a second run if its row disappeared.
    return await acceptLocalRun({ ...input, replayRunId: result.runId }, existing)
  } catch (error) {
    if (error instanceof FactoryError && error.code === 'factoryReplayMismatch')
      throw new ActionFailureError('runDispatchKeyConflict', undefined, undefined, { cause: error })
    if (error instanceof FactoryError && error.code === 'factorySourceMismatch') {
      if (input.dispatch && (await (existing ?? pool).query(...pgStatement(sql`SELECT id FROM ${agentRuns}
        WHERE "userId"=${userId} AND "workspaceId"=${workspaceId} AND "dispatchKey"=${input.dispatch.requestKey}`))).rowCount)
        throw new ActionFailureError('runDispatchKeyConflict', undefined, undefined, { cause: error })
      throw new ActionFailureError('runInvalid', undefined, undefined, { cause: error })
    }
    throw error
  }
}

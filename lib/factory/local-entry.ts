import 'server-only'
import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { agentRuns } from '../db/schema'
import { pgStatement } from '../tenant-data/pg-statement'
import { ActionFailureError } from '../action-error'
import { pool, withDatabaseClient } from '../db'
import { acceptLocalRun } from '../run-admission-store'
import { authorizeBlueprintWorker } from './blueprint-authority'
import { FactoryError } from './contract'
import { queueFactoryTask } from './task-dispatch'

type Admission = Parameters<typeof acceptLocalRun>[0]
type Accepted = Awaited<ReturnType<typeof acceptLocalRun>>

/** A delegate needs the live parent and a new assignment. A Fork can use
 * historical context, but it always has a separate request and thread. */
async function checkParent(tx: PoolClient, input: Admission, workspaceId: string) {
  const { userId, fork, delegation } = input
  if (delegation) {
    const grant = await authorizeBlueprintWorker(tx, { userId, workspaceId, runId: delegation.parentRunId, deviceId: input.deviceId })
    if (!grant || grant.stage !== 'execute') throw new ActionFailureError('runInvalid', { reason: 'delegationUnavailable' })
  }
  if (fork) {
    const parent = await tx.query(...pgStatement(sql`SELECT id FROM ${agentRuns}
      WHERE id=${fork.parentRunId} AND "userId"=${userId} AND "workspaceId"=${workspaceId} AND "issueId"=${input.issueId}
        AND "deletedAt" IS NULL AND "conversationArchivedAt" IS NULL FOR SHARE`))
    if (!input.dispatch?.requestKey || !parent.rowCount) throw new ActionFailureError('runInvalid', { reason: 'parentRunMismatch' })
  }
}

/** Share the Factory transaction with the local admission writer, including
 * its repository, credential and idempotency checks. Benchmark runs inherit
 * their source's settings, never its authority to start a worker. */
export async function queueLocalFactoryEntry(input: Admission, workspaceId: string, note?: string, existing?: PoolClient): Promise<Accepted> {
  const { userId, issueId, botId, agentId, deviceRepoId, definition, fork } = input
  const sourceEventId = input.continuation ? undefined : input.requestEventId
  const previousRunId = input.continuation ? undefined : input.profileSourceRunId
  const key = input.dispatch?.requestKey ?? (sourceEventId && `local:${sourceEventId}`)
  let accepted: Accepted | undefined
  try {
    const result = await queueFactoryTask(pool, userId, {
      issueId, botId, agentId, deviceRepoId, key, note, sourceEventId, previousRunId, fork,
      readOnly: definition.readOnly, independent: previousRunId ? undefined : true,
      selection: [definition.model, definition.apiKey?.keyId, definition.subscription?.bindingId, definition.readOnly,
        input.sourceRunId, input.delegation, input.threadSubmissionId, input.pinnedEnvironmentId, input.refreshTaskEnvironment],
      queue: async (tx, _user, _request, _bot, context) => {
        await checkParent(tx, input, workspaceId)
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
    if (error instanceof FactoryError && error.code === 'factoryReplayMismatch') throw new ActionFailureError('runDispatchKeyConflict')
    if (error instanceof FactoryError && error.code === 'factorySourceMismatch') {
      if (input.dispatch && (await (existing ?? pool).query(...pgStatement(sql`SELECT id FROM ${agentRuns}
        WHERE "userId"=${userId} AND "workspaceId"=${workspaceId} AND "dispatchKey"=${input.dispatch.requestKey}`))).rowCount) throw new ActionFailureError('runDispatchKeyConflict')
      throw new ActionFailureError('runInvalid')
    }
    throw error
  }
}

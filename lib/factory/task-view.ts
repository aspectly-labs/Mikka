import type { Pool, PoolClient } from 'pg'
import { actingContext } from '../activity-actor'
import { withDatabaseClient } from '../db/request-scope'
import { writeTransaction } from '../operations/write-transaction'
import { tokenWorkspace } from '../tokens/principal'
import { runsOutsideToken } from '../tokens/scope'
import { maskFactoryNote } from './note-mask'
import type { createFactoryStore, FactoryTask } from './store'

export type Instant = Date | string | null
export const iso = (value: Instant | undefined) => value == null ? null : new Date(value).toISOString()
export const text = (value: string | null, limit = 200) => value == null ? null : maskFactoryNote(value).slice(0, limit)
export const githubPullRequest = (value: unknown): string | null => typeof value === 'string'
  && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(value) ? value : null

type TaskStore = Pick<ReturnType<typeof createFactoryStore>, 'readTask'>
export type FactoryTaskReader<T = object> = (pool: Pool, store: TaskStore, userId: string, taskId: string) => Promise<T>

/** Keep the owner/Bot/source/issue locks until the complete projection has been read. */
export function factoryTaskReader<T>(project: (tx: PoolClient, task: FactoryTask) => Promise<T>): FactoryTaskReader<T> {
  return (pool, store, userId, taskId) => writeTransaction(pool, async tx => {
    const task = await store.readTask(tx, userId, taskId)
    return withDatabaseClient(tx, () => project(tx, task))
  }, { begin: 'BEGIN ISOLATION LEVEL REPEATABLE READ' })
}

export async function factoryRunVisibility(userId: string, attempts: readonly { boundRunId: string | null; runId: string | null }[]) {
  const actor = actingContext.getStore()
  const scopedWorkspace = actor?.userId === userId ? actor.tokenWorkspaceId : undefined
  const hiddenRuns = scopedWorkspace ? await runsOutsideToken({ id: userId, [tokenWorkspace]: scopedWorkspace },
    attempts.flatMap(attempt => attempt.boundRunId ? [attempt.boundRunId] : [])) : new Set<string>()
  // A historical binding that fails the owner join is private, not an unbound control stage.
  for (const attempt of attempts) if (attempt.boundRunId && !attempt.runId) hiddenRuns.add(attempt.boundRunId)
  return { hiddenRuns, scopedWorkspace }
}

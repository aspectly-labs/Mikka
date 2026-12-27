import type { Pool, PoolClient } from 'pg'
import { remainingRequestBudget, type RequestBudget } from '@/lib/request-budget'
import { connectForCommitEffects } from './commit-effects'

/**
 * Shared connection-lifecycle limits for ordinary APP and Workspace pools.
 *
 * Startup packet timeout parameters (`statement_timeout`, `lock_timeout`,
 * `idle_in_transaction_session_timeout`) are intentionally omitted here:
 * Neon/PgBouncer transaction pooling rejects or ignores untracked startup
 * parameters, `on('connect')` SET leaks across logical clients, and
 * `directPoolOptions` inherits pool options onto direct advisory-lock sessions.
 * SQL execution deadlines are enforced transaction-locally via `applyExecutionDeadline`.
 */
export const DEFAULT_POOL_LIMITS = Object.freeze({
  max: 5,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 20_000,
})

export type ExecutionDeadline = Readonly<{
  lockTimeoutMs: number
  statementTimeoutMs: number
  idleInTransactionTimeoutMs: number
}>

/**
 * Classified per-entry-point SQL execution deadline profiles (milliseconds).
 * Dedicated long-running paths (e.g. captures 110s, migrations, builtin gateway
 * watcher explicit 0) keep their own specialized budgets.
 */
export const DB_EXECUTION_DEADLINES = Object.freeze({
  read: Object.freeze({ lockTimeoutMs: 5_000, statementTimeoutMs: 10_000, idleInTransactionTimeoutMs: 30_000 }),
  billingAdmission: Object.freeze({ lockTimeoutMs: 5_000, statementTimeoutMs: 10_000, idleInTransactionTimeoutMs: 30_000 }),
  billingWrite: Object.freeze({ lockTimeoutMs: 10_000, statementTimeoutMs: 15_000, idleInTransactionTimeoutMs: 30_000 }),
  governanceQuota: Object.freeze({ lockTimeoutMs: 5_000, statementTimeoutMs: 5_000, idleInTransactionTimeoutMs: 30_000 }),
  governanceWrite: Object.freeze({ lockTimeoutMs: 5_000, statementTimeoutMs: 10_000, idleInTransactionTimeoutMs: 30_000 }),
  mailboxGuard: Object.freeze({ lockTimeoutMs: 5_000, statementTimeoutMs: 5_000, idleInTransactionTimeoutMs: 30_000 }),
  mailboxTransaction: Object.freeze({ lockTimeoutMs: 5_000, statementTimeoutMs: 10_000, idleInTransactionTimeoutMs: 30_000 }),
} satisfies Record<string, ExecutionDeadline>)

export type ExecutionDeadlineProfile = keyof typeof DB_EXECUTION_DEADLINES

const CLAMP_DEADLINE_SQL = `SELECT set_config(settings.name,
  least(coalesce(nullif(settings.setting::int, 0), budget.ms), budget.ms)::text, true)
  FROM pg_catalog.pg_settings settings
  JOIN (VALUES ('lock_timeout', $1::int), ('statement_timeout', $2::int), ('idle_in_transaction_session_timeout', $3::int)) budget(name, ms)
  ON settings.name = budget.name`

function positiveTimeoutMs(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 1) {
    throw new RangeError(`Invalid database ${name}: expected positive milliseconds, got ${value}`)
  }
  return Math.floor(value)
}

/** Resolve a classified execution deadline, clamping against any active request budget. */
export function resolveExecutionDeadline(
  profile: ExecutionDeadlineProfile,
  budget?: RequestBudget,
): ExecutionDeadline {
  const base = DB_EXECUTION_DEADLINES[profile]
  const cap = budget ? remainingRequestBudget(budget) : Number.POSITIVE_INFINITY
  return Object.freeze({
    lockTimeoutMs: positiveTimeoutMs('lock_timeout', Math.min(base.lockTimeoutMs, cap)),
    statementTimeoutMs: positiveTimeoutMs('statement_timeout', Math.min(base.statementTimeoutMs, cap)),
    idleInTransactionTimeoutMs: positiveTimeoutMs('idle_in_transaction_session_timeout', Math.min(base.idleInTransactionTimeoutMs, cap)),
  })
}

/**
 * Build the single-roundtrip, transaction-local PostgreSQL deadline clamp query.
 * Honors tighter inherited role/database defaults (`least(...)`) and treats `0`
 * (disabled) as unbounded (`nullif(..., 0)`).
 */
export function buildExecutionDeadlineQuery(deadline: ExecutionDeadline): {
  text: string
  values: [number, number, number]
} {
  return {
    text: CLAMP_DEADLINE_SQL,
    values: [
      positiveTimeoutMs('lock_timeout', deadline.lockTimeoutMs),
      positiveTimeoutMs('statement_timeout', deadline.statementTimeoutMs),
      positiveTimeoutMs('idle_in_transaction_session_timeout', deadline.idleInTransactionTimeoutMs),
    ],
  }
}

/** Apply a transaction-local execution deadline on an already-started transaction client. */
export async function applyExecutionDeadline(
  client: Pick<PoolClient, 'query'>,
  profile: ExecutionDeadlineProfile,
  budget?: RequestBudget,
): Promise<ExecutionDeadline> {
  const deadline = resolveExecutionDeadline(profile, budget)
  const query = buildExecutionDeadlineQuery(deadline)
  await client.query(query.text, query.values)
  return deadline
}

/**
 * Run a write or read-write transaction under the canonical execution deadline
 * contract: observes commit effects, clamps transaction-local timeouts, preserves
 * the primary error if rollback fails, and discards broken connections.
 */
export async function withExecutionDeadlineTransaction<T>(
  pool: Pick<Pool, 'connect'>,
  profile: ExecutionDeadlineProfile,
  work: (tx: PoolClient) => Promise<T>,
  options?: { budget?: RequestBudget },
): Promise<T> {
  if (options?.budget) remainingRequestBudget(options.budget)
  const tx = await connectForCommitEffects(pool)
  let releaseError: Error | true | undefined
  let began = false
  const onConnectionError = (error: Error) => {
    releaseError ??= error
  }
  tx.on('error', onConnectionError)
  try {
    await tx.query('BEGIN')
    began = true
    await applyExecutionDeadline(tx, profile, options?.budget)
    const result = await work(tx)
    await tx.query('COMMIT')
    return result
  } catch (error) {
    if (began && !releaseError) {
      try {
        await tx.query('ROLLBACK')
      } catch (rollbackError) {
        releaseError ??= rollbackError instanceof Error ? rollbackError : true
      }
    }
    throw error
  } finally {
    try {
      tx.release(releaseError)
    } finally {
      tx.off('error', onConnectionError)
    }
  }
}

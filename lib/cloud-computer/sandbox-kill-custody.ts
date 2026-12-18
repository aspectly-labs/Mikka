import 'server-only'
import type { Pool } from 'pg'
import { NotFoundError, SandboxNotFoundError } from 'e2b'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import { cleanupErrorIdentifier } from '@/lib/account/cleanup-result'
import { armDueTimerSoon } from '@/lib/due-timer'
import { settleE2BAwakeInterval } from './e2b-compute-billing'

export type KillSandbox = (ownerId: string, sandboxId: string) => Promise<string | void>
type KillDatabase = Pick<Pool, 'query'> & Partial<Pick<Pool, 'connect'>>

async function settleKilledSandbox(database: KillDatabase, row: PendingSandboxKill, endedAt: Date) {
  if (!database.connect) {
    await settleE2BAwakeInterval(row.ownerId, row.sandboxId, endedAt, database)
    return
  }
  const client = await database.connect()
  try {
    await client.query('BEGIN')
    await settleE2BAwakeInterval(row.ownerId, row.sandboxId, endedAt, client)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

/** The provider no longer has this sandbox (deleted, expired or killed outside Mikka). */
export function sandboxGone(error: unknown) {
  if (error instanceof SandboxNotFoundError) return true
  const status = error && typeof error === 'object' ? (error as { status?: unknown; statusCode?: unknown }).status ?? (error as { statusCode?: unknown }).statusCode : undefined
  return error instanceof NotFoundError || status === 404
}

/** A kill that keeps failing waits longer each time: 1, 2, 4 … minutes, at most 6 hours. */
const NEXT_ATTEMPT_SQL = `now() + least(interval '1 minute' * power(2, least(attempts, 20)), interval '6 hours')`

export interface PendingSandboxKill { sandboxId: string; ownerId: string; attempts?: number }

async function recordKillFailure(database: KillDatabase, row: PendingSandboxKill, error: unknown, event: 'sandbox_kill_failed' | 'sandbox_kill_settlement_failed') {
  const reason = cleanupErrorIdentifier(error)
  let attempts = (row.attempts ?? 0) + 1
  try {
    const updated = await database.query<{ attempts: number }>(`UPDATE sandbox_kill_retries SET "nextAttemptAt"=${NEXT_ATTEMPT_SQL},attempts=attempts+1,
      "lastAttemptAt"=now(),"lastError"=$2 WHERE "sandboxId"=$1 RETURNING attempts`, [row.sandboxId, reason])
    attempts = updated.rows[0]?.attempts ?? attempts
  } catch (updateError) {
    logCodedError(new CodedError('sandbox_kill_retry_update_failed', { cause: updateError }), { sandboxId: row.sandboxId, ownerId: row.ownerId, reason })
  }
  logCodedError(new CodedError(event, { cause: error }), { sandboxId: row.sandboxId, ownerId: row.ownerId, attempts, reason })
  return false
}

export type SandboxKillAttemptResult = Readonly<{ acknowledged: boolean; completed: boolean }>

async function attemptSandboxKillDetailed(database: KillDatabase, kill: KillSandbox, row: PendingSandboxKill): Promise<SandboxKillAttemptResult> {
  let keyId: string | void = undefined
  let acknowledged = false
  try {
    keyId = await kill(row.ownerId, row.sandboxId)
    acknowledged = true
  } catch (error) {
    if (!sandboxGone(error)) {
      return { acknowledged: false, completed: await recordKillFailure(database, row, error, 'sandbox_kill_failed') }
    }
    acknowledged = true
  }
  try {
    await settleKilledSandbox(database, row, new Date())
  } catch (error) {
    return { acknowledged, completed: await recordKillFailure(database, row, error, 'sandbox_kill_settlement_failed') }
  }
  try {
    await database.query('DELETE FROM sandbox_kill_retries WHERE "sandboxId"=$1 AND "ownerId"=$2', [row.sandboxId, row.ownerId])
  } catch (error) {
    logCodedError(new CodedError('sandbox_kill_custody_delete_failed', { cause: error }), { sandboxId: row.sandboxId, ownerId: row.ownerId })
    return { acknowledged, completed: false }
  }
  console.info(JSON.stringify({ event: 'sandbox_killed', sandboxId: row.sandboxId, ownerId: row.ownerId, ...(keyId ? { keyId } : {}) }))
  return { acknowledged, completed: true }
}

/**
 * One kill; the retry row goes once E2B confirms it or no longer has the
 * sandbox and the machine's billing settlement has been durably applied. A
 * failure keeps the row with its reason (error name and code, never provider
 * text: it could carry a key or account detail) and is logged, so cleanup that
 * cannot go through is seen, not retried in silence. Settlement is idempotent,
 * so a crash after a provider acknowledgement replays safely on the next retry.
 * Never throws.
 */
export async function attemptSandboxKill(database: KillDatabase, kill: KillSandbox, row: PendingSandboxKill) {
  return (await attemptSandboxKillDetailed(database, kill, row)).completed
}

/** Put one sandbox under durable cleanup custody before its first best-effort
 * provider delete. The retry row is the custody proof; attemptSandboxKill removes
 * it only after provider acknowledgement or a definite not-found plus the
 * idempotent post-kill settlement. */
export async function killSandboxWithRetryDetailed(database: KillDatabase, ownerId: string, sandboxId: string, kill: KillSandbox): Promise<SandboxKillAttemptResult> {
  await database.query('INSERT INTO sandbox_kill_retries ("sandboxId","ownerId") VALUES ($1,$2) ON CONFLICT ("sandboxId") DO NOTHING', [sandboxId, ownerId])
  armDueTimerSoon('run-recovery')
  return attemptSandboxKillDetailed(database, kill, { ownerId, sandboxId })
}

export async function killSandboxWithRetry(database: KillDatabase, ownerId: string, sandboxId: string, kill: KillSandbox) {
  return (await killSandboxWithRetryDetailed(database, ownerId, sandboxId, kill)).completed
}

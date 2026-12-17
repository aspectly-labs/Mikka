import 'server-only'
import type { Pool } from 'pg'
import { NotFoundError, SandboxNotFoundError } from 'e2b'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'
import { cleanupErrorIdentifier } from '@/lib/account/cleanup-result'
import { armDueTimerSoon } from '@/lib/due-timer'

export type KillSandbox = (ownerId: string, sandboxId: string) => Promise<string | void>

/** The provider no longer has this sandbox (deleted, expired or killed outside Mikka). */
export function sandboxGone(error: unknown) {
  if (error instanceof SandboxNotFoundError) return true
  const status = error && typeof error === 'object' ? (error as { status?: unknown; statusCode?: unknown }).status ?? (error as { statusCode?: unknown }).statusCode : undefined
  return error instanceof NotFoundError || status === 404
}

/** A kill that keeps failing waits longer each time: 1, 2, 4 … minutes, at most 6 hours. */
const NEXT_ATTEMPT_SQL = `now() + least(interval '1 minute' * power(2, least(attempts, 20)), interval '6 hours')`

export interface PendingSandboxKill { sandboxId: string; ownerId: string; attempts?: number }

/**
 * One kill; the retry row goes once E2B confirms it or no longer has the
 * sandbox. A failure keeps the row with its reason (error name and code, never
 * provider text: it could carry a key or account detail) and is logged, so a
 * kill that cannot go through is seen, not retried in silence. Never throws.
 */
export async function attemptSandboxKill(database: Pick<Pool, 'query'>, kill: KillSandbox, row: PendingSandboxKill) {
  let keyId: string | void = undefined
  try { keyId = await kill(row.ownerId, row.sandboxId) }
  catch (error) {
    if (!sandboxGone(error)) {
      const reason = cleanupErrorIdentifier(error)
      const updated = await database.query<{ attempts: number }>(`UPDATE sandbox_kill_retries SET "nextAttemptAt"=${NEXT_ATTEMPT_SQL},attempts=attempts+1,
        "lastAttemptAt"=now(),"lastError"=$2 WHERE "sandboxId"=$1 RETURNING attempts`, [row.sandboxId, reason])
      logCodedError(new CodedError('sandbox_kill_failed', { cause: error }),
        { sandboxId: row.sandboxId, ownerId: row.ownerId, attempts: updated.rows[0]?.attempts ?? 0, reason })
      return false
    }
  }
  await database.query('DELETE FROM sandbox_kill_retries WHERE "sandboxId"=$1 AND "ownerId"=$2', [row.sandboxId, row.ownerId])
  console.info(JSON.stringify({ event: 'sandbox_killed', sandboxId: row.sandboxId, ownerId: row.ownerId, ...(keyId ? { keyId } : {}) }))
  return true
}

/** Put one sandbox under durable kill custody before its first best-effort
 * provider delete. The retry row is the custody proof; attemptSandboxKill removes
 * it only after provider acknowledgement or a definite not-found. */
export async function killSandboxWithRetry(database: Pick<Pool, 'query'>, ownerId: string, sandboxId: string, kill: KillSandbox) {
  await database.query('INSERT INTO sandbox_kill_retries ("sandboxId","ownerId") VALUES ($1,$2) ON CONFLICT ("sandboxId") DO NOTHING', [sandboxId, ownerId])
  armDueTimerSoon('run-recovery')
  return attemptSandboxKill(database, kill, { ownerId, sandboxId })
}

import 'server-only'
import { withPoolTransaction } from '../db/pool-transaction'
import { e2bResourceAccount } from '@/lib/secrets/e2b-resource'
import { Sandbox } from 'e2b'
import { armDueTimerSoon } from '@/lib/due-timer'
import { isCloudEdition } from '@/lib/edition'
import { E2B_RENEW_LEAD_MS, E2B_REVIEW_TIMEOUT_MARGIN_MS } from '../cloud-computer/e2b-compute-billing'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, devices, issues } from '@/lib/db/schema'
import { TerminalError } from '@mikka/protocol/coding-terminal'
import { bestEffortCleanup } from '../primitives/cleanup'
import { withE2BErrors } from '@/lib/secrets/e2b-runtime'
import { cloudflareReview, reviewReply } from './cloudflare-review'
import type { ReviewSessionLease } from './review-sessions'
import type { TaskReviewAuthority } from './review-authority'
import { readEnv } from '@/lib/env/server'
import { safePointSettledSql } from '@/lib/run-safe-point'

type Lease = ReviewSessionLease
type Dependencies = { database: Pick<Pool, 'connect' | 'query'>; resume: (scope: TaskReviewAuthority & { sandboxId: string }, milliseconds: number, signal?: AbortSignal) => Promise<void | number> }
const TERMINAL = new Set(['succeeded', 'failed'])
const dialect = new PgDialect()

/** A review lease resumes the same parked VM's memory, never an Agent claim,
 * device credential, worker bootstrap, repository checkout or new sandbox. */
export async function resumeReviewMachine(scope: TaskReviewAuthority, lease: Lease, signal?: AbortSignal,
  dependencies?: Dependencies): Promise<void> {
  if (scope.machineKind !== 'cloud') return
  const sponsored = scope.sponsoredPlacement && cloudflareReview(scope,lease,lease.reviewKind ?? 'terminal')
  const attach = async () => {
    if (sponsored && (await reviewReply(sponsored,'attach',{},signal)).attached !== true)
      throw new TerminalError('terminal_binding_changed')
  }
  if (scope.machineStatus === 'running') { await attach(); return }
  if (!scope.sandboxId || scope.machineStatus !== 'paused' || !scope.nativeExitedProof || !TERMINAL.has(scope.runStatus))
    throw new TerminalError('terminal_already_controlled')
  signal?.throwIfAborted()
  const database = dependencies?.database ?? (await import('@/lib/db')).pool
  const resume = dependencies?.resume ?? (async (target, milliseconds, abort) => {
    const { withE2BProviderTime, E2B_TIMEOUT_REQUEST_BUDGET_MS } = await import('../cloud-computer/e2b-compute-billing')
    const account = await e2bResourceAccount(target.ownerId, 'sandbox', target.sandboxId)
    const options = { apiKey: account.apiKey, requestTimeoutMs: E2B_TIMEOUT_REQUEST_BUDGET_MS, signal: abort, retries: 0,
      proxy: readEnv('HTTPS_PROXY') ?? readEnv('https_proxy') }
    const requested = milliseconds + (isCloudEdition() ? E2B_REVIEW_TIMEOUT_MARGIN_MS : 0)
    return withE2BProviderTime(target.ownerId, target.sandboxId, requested, {
      providerScope: account.scope,
      inspect: () => withE2BErrors(target.ownerId, false, () => Sandbox.getInfo(target.sandboxId, options)),
    }, async timeoutMs => {
      const deadline = Date.now() + timeoutMs
      await withE2BErrors(target.ownerId, false, () => Sandbox.connect(target.sandboxId, { ...options, timeoutMs }))
      return deadline
    })
  })
  const values = [scope.runId, scope.ownerId, scope.workspaceId, scope.deviceId, scope.sandboxId,
    scope.machineEpoch, scope.machineOperationId, lease.id, scope.bindingId]
  const eligible = sql`m."runId"=${scope.runId} AND m."ownerId"=${scope.ownerId} AND m."workspaceId"=${scope.workspaceId} AND m."deviceId"=${scope.deviceId}
    AND m."sandboxId"=${scope.sandboxId} AND m.epoch=${scope.machineEpoch} AND m."operationId"=${scope.machineOperationId}
    AND r.id=m."runId" AND r."userId"=${scope.ownerId} AND r."stopRequestedAt" IS NULL
    AND r.status IN ('succeeded','failed')
    AND ${safePointSettledSql('r')}
    AND i.id=m."issueId" AND i.status NOT IN ('done','canceled','duplicate')
    AND i.content->'attrs'->'mikka'->>'deletedAt' IS NULL
    AND d.id=m."deviceId" AND d."ownerId"=${scope.ownerId} AND d.enabled=true AND d."removedAt" IS NULL
    AND EXISTS (SELECT 1 FROM coding_review_sessions s WHERE s.id=${lease.id} AND s."runId"=${scope.runId}
      AND s."ownerId"=${scope.ownerId} AND s."workspaceId"=${scope.workspaceId} AND s."deviceId"=${scope.deviceId} AND s."sandboxId"=${scope.sandboxId}
      AND s."machineEpoch"=${scope.machineEpoch} AND s."machineOperationId"=${scope.machineOperationId} AND s."bindingId"=${scope.bindingId}
      AND s."revokedAt" IS NULL AND s."expiresAt">clock_timestamp())`
  await withPoolTransaction(database, async client => {
    await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='5s'; SET LOCAL idle_in_transaction_session_timeout='15s'")
    // Same APP lock order as lifecycle/deletion. Do not hold any lock across
    // E2B I/O; the durable lease/intent fences its completion afterwards.
    const lockIssue = dialect.sqlToQuery(sql`SELECT id FROM ${issues} WHERE id=${scope.taskId} FOR SHARE`)
    const lockRun = dialect.sqlToQuery(sql`SELECT id FROM ${agentRuns} WHERE id=${scope.runId} AND "userId"=${scope.ownerId} FOR SHARE`)
    await client.query(lockIssue.sql, lockIssue.params)
    await client.query(lockRun.sql, lockRun.params)
    await client.query('SELECT "runId" FROM thread_machines WHERE "runId"=$1 FOR UPDATE', [scope.runId])
    const claimed = await drizzle(client).execute(sql`UPDATE thread_machines m SET lifecycle=m.lifecycle||jsonb_build_object(
        'phase','review_resume_requested','reviewSessionId',${lease.id}::text),"lifecycleAt"=clock_timestamp()
      FROM ${agentRuns} r,${issues} i,${devices} d WHERE ${eligible} AND m.state='paused'
      AND (m."workerLeaseUntil" IS NULL OR m."workerLeaseUntil"<=clock_timestamp()) RETURNING m."runId"`)
    if (!claimed.rowCount) throw new TerminalError('terminal_binding_changed')
  })

  try {
    signal?.throwIfAborted()
    const remaining = Math.min(300_000, Date.parse(lease.expiresAt) - Date.now())
    if (remaining <= 0) throw new TerminalError('terminal_unavailable', { detail: 'lease' })
    const deadline = sponsored ? await attach() : await resume({ ...scope, sandboxId: scope.sandboxId }, remaining, signal)
    const reviewDue = typeof deadline === 'number' && deadline < Date.parse(lease.expiresAt)
      ? Math.max(Date.now(), deadline - E2B_RENEW_LEAD_MS + 3_000) : null
    signal?.throwIfAborted()
    const applied = await drizzle(database as Pool).execute(sql`UPDATE thread_machines m SET state='running',"runningSince"=clock_timestamp(),
      "lastActiveAt"=clock_timestamp(),"lifecycleAt"=LEAST(
        (SELECT "expiresAt" FROM coding_review_sessions WHERE id=${lease.id}),to_timestamp(${reviewDue}::double precision/1000)),
      lifecycle=(m.lifecycle-'pausedAt')||jsonb_build_object('phase','review_resumed','reviewSessionId',${lease.id}::text)
      FROM ${agentRuns} r,${issues} i,${devices} d WHERE ${eligible} AND m.state='paused'
        AND m.lifecycle->>'phase'='review_resume_requested' AND m.lifecycle->>'reviewSessionId'=${lease.id}::text
      RETURNING m."runId"`)
    if (!applied.rowCount) throw new TerminalError('terminal_binding_changed')
    if (reviewDue !== null) armDueTimerSoon('run-recovery')
  } catch (cause) {
    // An SDK error is not proof the VM remained paused. Make the existing
    // lifecycle reconcile provider truth promptly after the caller closes its
    // review lease; never delete files, mint credentials or retry execution.
    await bestEffortCleanup('coding-workspace.review-resume-failed', () => database.query(`UPDATE thread_machines SET "lifecycleAt"=clock_timestamp(),
      lifecycle=lifecycle||jsonb_build_object('phase','review_resume_failed')
      WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "deviceId"=$4 AND "sandboxId"=$5
        AND epoch=$6 AND "operationId"=$7 AND lifecycle->>'reviewSessionId'=$8::text`, values.slice(0, 8)))
    if (cause instanceof TerminalError) throw cause
    throw new TerminalError('terminal_unavailable', { detail: 'runtime', cause })
  }
}

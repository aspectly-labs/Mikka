import { runChanged } from '../live/panels'
// What a cloud thread worker printed, visible while it runs and kept after.
//
// The worker starts as an E2B background command. Its output is streamed to
// the server's logs through onStdout/onStderr
// (https://docs.e2b.dev/commands/background.md) and also tee'd into a file in
// the sandbox. A registration timeout can recover the tail from that same
// sandbox. Parking never reconnects a machine just to read its logs.
import { channel } from 'node:diagnostics_channel'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '@/lib/db/schema'
import { THREAD_WORKER_LOG } from '../computer/registration-command'
import { runListChanged } from '../live/lists'
import { isRuntimeGuardPhase, isRuntimeRefreshCode } from '../computer/runtime-refresh-refusal'
import { safeErrorSummary } from '@/lib/primitives/cleanup'
import { e2bErrorStatus } from './machine-types'

type Mask = (text: string) => string

const DAEMON_LOGS = '/home/user/.mikka/worker/logs'
const TAIL_MAX = 8000
const logEmitFailedChannel = channel('mikka:cloud-computer:log-emit-failed')

export type RuntimeRefreshPhase = 'admission' | 'execution_identity' | 'question_machine' | 'question_source' |
  'provider_state' | 'connect' | 'record_sandbox' | 'post_connect_admission' |
  'bootstrap_worker' | 'runtime_configuration' | 'read_worker' | 'verify_worker' | 'install_computer' | 'stage_admission' | 'stage_release' | 'switch_release' |
  'read_refreshed_worker' | 'verify_refreshed_worker' | 'start_desktop' | 'credential_bootstrap' | 'publish_bootstrap' | 'start_worker' | 'worker_register' |
  'verify_runtime' | 'finish' | 'rollback'
const REFRESH_ERROR_CLASSES = new Set(['Error', 'TypeError', 'SyntaxError', 'AbortError', 'TimeoutError', 'SandboxError',
  'InvalidArgumentError', 'NotEnoughSpaceError', 'NotFoundError', 'FileNotFoundError', 'SandboxNotFoundError',
  'SandboxNotRunningError', 'SandboxUnreachableError', 'AuthenticationError', 'RateLimitError', 'ServiceBusyError',
  'CommandExitError', 'E2BKeyError', 'RuntimeRefreshError'])
const REFRESH_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EINVAL', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND',
  'EAI_AGAIN', 'EPIPE', 'ABORT_ERR', 'ERR_INVALID_URL', '57014', '55P03', 'e2b_key_missing', 'e2b_key_invalid',
  'e2b_limit_reached', 'e2b_template_unavailable', 'e2b_unavailable'])

/** Maintenance failures must be diagnosable before a worker can register. Only
 * fixed classifications and bounded numbers leave this boundary, never the
 * provider's message, stack, command, output, URL or credential-bearing cause. */
export function logRuntimeRefreshFailure(runId: string, phase: RuntimeRefreshPhase, error: unknown,
  operation: 'refresh' | 'start' = 'refresh') {
  try {
    const value = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown; exitCode?: unknown; runtimePhase?: unknown } : {}
    const name = value.name, code = value.code
    const errorClass = typeof name === 'string' && REFRESH_ERROR_CLASSES.has(name) ? name : 'unknown'
    const runtimeCode = errorClass === 'RuntimeRefreshError' && isRuntimeRefreshCode(code)
    const errorCode = runtimeCode || typeof code === 'string' && REFRESH_ERROR_CODES.has(code) ? code : 'unknown'
    const runtimePhase = runtimeCode ? value.runtimePhase : undefined
    const status = e2bErrorStatus(error), exitCode = value.exitCode
    console.warn(JSON.stringify({ event: operation === 'start' ? 'thread_runtime_start_failed' : 'thread_runtime_refresh_failed', runId, phase, errorClass, errorCode,
      ...(isRuntimeGuardPhase(runtimePhase) ? { runtimePhase } : {}),
      ...(status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
      ...(typeof exitCode === 'number' && Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? { exitCode } : {}),
    }))
  } catch {
    // Diagnostic emission cannot replace the original refresh error or block lease rollback.
    // Publish zero-I/O diagnostics_channel metadata without touching untrusted error getters or stderr.
    logEmitFailedChannel.publish({
      event: 'thread_runtime_log_emit_failed',
      runId,
      phase,
    })
  }
}

type TailSandbox = { commands: { run(cmd: string, opts: { user: 'root'; timeoutMs: number }): Promise<{ stdout: string }> } }

/** The last lines of the worker and daemon logs, or null. Never throws, never waits past the timeout. */
export async function readWorkerTail(sandbox: TailSandbox): Promise<string | null> {
  const timeoutMs = 8_000
  let timer: ReturnType<typeof setTimeout> | undefined
  const read = (async (): Promise<string | null> => {
    try {
      const { stdout } = await sandbox.commands.run(
        `tail -n 200 ${THREAD_WORKER_LOG} 2>/dev/null; for f in ${DAEMON_LOGS}/*; do [ -f "$f" ] && echo "--- $f" && tail -n 200 "$f"; done 2>/dev/null; true`,
        { user: 'root', timeoutMs },
      )
      const text = stdout.trim()
      return text ? text.slice(-TAIL_MAX) : null
    } catch (error) {
      console.warn('[cloud-computer] Failed to read worker log tail', safeErrorSummary(error))
      return null
    }
  })()
  try {
    return await Promise.race([read, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs) })])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Keeps a tail with the machine (masked with the workspace's secrets). With
 * `asError`, a run that has no error yet also gets it as its error: a
 * provisioning failure says what the worker printed.
 */
export async function saveWorkerTail(query: Pick<Pool, 'query'>, runId: string, tail: string | null, mask: Mask, asError?: string) {
  if (!tail) return
  const masked = mask(tail).slice(-TAIL_MAX)
  await query.query('UPDATE thread_machines SET "logTail"=$2 WHERE "runId"=$1', [runId, masked])
  if (asError) {
    const stmt = new PgDialect().sqlToQuery(sql`UPDATE ${agentRuns} SET error=${`${asError}\n${masked}`.slice(-TAIL_MAX)} WHERE id=${runId} AND error IS NULL RETURNING id`)
    const updated = await query.query(stmt.sql, stmt.params)
    if (updated.rowCount) { await runListChanged(query, runId); await runChanged(query, runId) }
  }
}


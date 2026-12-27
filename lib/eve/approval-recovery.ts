import type { Pool } from 'pg'
import { z } from 'zod'
import { snapshotDigest as digest } from '../operations/write-target'
import { writeBindingSchema } from '../operations/write-binding'
import type { WriteActionName } from '../operations/write-contract'
import type { WriteRequestContext } from '../operations/write-transaction'
import { personalWriteCallIntent } from '../operations/write-runtime'
import { OperationError } from '../operations/write-error'
import type { ApprovalCall, ApprovalRecord, ApprovalRecoveryResult } from './approval-bridge'

export const EVE_WRITE_RECEIPT_CAPABILITIES = {
  call_app_tool: { receipt: 'pending_actions', authoritativeReadback: false, outerConvergence: false },
  send_email: { receipt: 'pending_actions', authoritativeReadback: false, outerConvergence: false },
  create_calendar_event: { receipt: 'pending_actions', authoritativeReadback: false, outerConvergence: false },
  update_calendar_event: { receipt: 'pending_actions', authoritativeReadback: false, outerConvergence: false },
  append_notion_paragraph: { receipt: 'operation_ledger', authoritativeReadback: true, outerConvergence: true },
  send_slack_message: { receipt: 'operation_ledger', authoritativeReadback: true, outerConvergence: true },
  cancel_calendar_event: { receipt: 'operation_ledger', authoritativeReadback: true, outerConvergence: true },
} as const
const supported = new Set(Object.entries(EVE_WRITE_RECEIPT_CAPABILITIES).filter(([, capability]) => capability.outerConvergence).map(([name]) => name))
type PendingRow = {
  id: string
  action: string
  input: unknown
  operationBinding: z.infer<typeof writeBindingSchema>
  context: unknown
}

function validatedPending(row: PendingRow | undefined, call: ApprovalCall, record: ApprovalRecord): PendingRow | null {
  if (!row || row.action !== call.name) return null
  const parsed = writeBindingSchema.safeParse(row.operationBinding)
  if (!parsed.success) return null
  const binding = parsed.data
  if (digest(row.input) !== binding.payloadDigest || digest(row.context ?? null) !== binding.contextDigest) return null
  const run = binding.run
  if (!run || run.runId !== call.executionId || run.botId !== call.botId || run.workspaceId !== call.workspaceId) return null
  // Rebuild the exact native binding reviewed by the outer approval. Account,
  // version, context and the canonical policy binding all participate; a
  // tampered actionId or intent alias therefore cannot borrow another write.
  const native = { ownerId: call.ownerId, botId: binding.run?.botId ?? null, action: call.name, input: row.input,
    accountId: binding.accountId, version: binding.version, context: row.context ?? null, policy: binding }
  if (digest(['allow', native]) !== record.planDigest) return null
  return { ...row, operationBinding: binding }
}

/** Read-only convergence for the three run-bound ledger tools. This never
 * reserves, claims, invokes or sends again: it only resolves the existing
 * pending action, validates the immutable outer plan, and uses the existing
 * authorized readback/reconcile path. */
export interface EveApprovalRecoveryDeps {
  pool?: Pick<Pool, 'query'>
  operations?: (action: WriteActionName, context?: WriteRequestContext) => { readback(ownerId: string, id: string): Promise<unknown> }
}

export async function recoverEveApprovedWrite(call: ApprovalCall, record: ApprovalRecord, signal?: AbortSignal, deps: EveApprovalRecoveryDeps = {}): Promise<ApprovalRecoveryResult | undefined> {
  if (!supported.has(call.name) || !call.executionId) return undefined
  signal?.throwIfAborted()
  const pool = deps.pool ?? (await import('../db')).pool
  const columns = 'id,action,input,"operationBinding",context'
  let row: PendingRow | undefined
  const stored = record.output && typeof record.output === 'object' ? (record.output as { actionId?: unknown }).actionId : undefined
  if (record.status === 'done') {
    if (typeof stored !== 'string' || !z.uuid().safeParse(stored).success) return undefined
    row = (await pool.query<PendingRow>(`SELECT ${columns} FROM pending_actions WHERE id=$1 AND "userId"=$2`, [stored, call.ownerId])).rows[0]
  } else {
    const intentKey = personalWriteCallIntent(call.executionId, call.callId).toLowerCase()
    const rows = (await pool.query<PendingRow>(`SELECT ${columns} FROM pending_actions WHERE "userId"=$1 AND lower("intentKey")=$2`, [call.ownerId, intentKey])).rows
    if (rows.length !== 1) return undefined
    row = rows[0]
  }
  const pending = validatedPending(row, call, record)
  if (!pending) return undefined
  const operations = deps.operations ?? (await import('../operations/write-runtime')).personalWriteRuntime().operations
  const service = operations(call.name as WriteActionName, { signal })
  let result: { status?: string; error?: string | null; actionId?: string; outcome?: unknown }
  try {
    result = await service.readback(call.ownerId, pending.id) as typeof result
  } catch (error) {
    // An actionId can still point at more than one canonical intent after a
    // legacy alias migration. Preserve the existing unknown projection while
    // keeping cancellation, infrastructure and binding errors visible to the
    // gateway as failures.
    if (error instanceof OperationError && error.message === 'operationIntentAmbiguous') {
      return { kind: 'uncertain', output: { status: 'running', error: 'operationUncertain', actionId: pending.id } }
    }
    throw error
  }
  if (result.status === 'running' || result.error === 'operationUncertain' || result.error === 'writeUnconfirmed') {
    return { kind: 'uncertain', output: { status: 'running', error: 'operationUncertain', actionId: pending.id } }
  }
  const { maskDeep, credentialMasker } = await import('../secrets/mask')
  return { kind: 'converged', output: maskDeep(result, credentialMasker) }
}

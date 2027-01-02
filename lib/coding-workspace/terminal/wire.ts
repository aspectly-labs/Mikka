import { createHash, createHmac, randomUUID } from 'node:crypto'
import { boundedBytes } from '@mikka/protocol/bounded-json'
import { TerminalError, TERMINAL_STATUS } from '@mikka/protocol/coding-terminal'
import type { CloudflareReview } from '../cloudflare-review'
import type { ReviewSessionLease } from '../review-sessions'
import type { TaskReviewAuthority } from '../review-authority'
import { safeErrorSummary } from '../../primitives/cleanup'
import { parseJsonResult } from '../../primitives/json'

type TerminalOperation = 'stream' | 'input' | 'resize' | 'close' | 'revoke' | 'inspect'
export type TerminalLease = ReviewSessionLease
export type TerminalTarget = { runId: string; ownerId: string; workspaceId: string; sandboxId: string }
export type TerminalPrepared = { cloudflare?: CloudflareReview; origin: string; boot: string; key: Buffer; bindingId: string }

/** Instance-specific key. The app secret itself never leaves the server. */
export function terminalKey(target: Pick<TerminalTarget, 'ownerId' | 'workspaceId' | 'sandboxId'>, secret: string | undefined) {
  if (!secret || secret.length < 32) throw new TerminalError('terminal_unavailable', { detail: 'configuration' })
  return createHmac('sha256', secret).update(JSON.stringify(['mikka:review-terminal:v1', target.workspaceId, target.ownerId, target.sandboxId])).digest()
}

/** Call inside the final short authority/lease transaction. The captured boot
 * nonce cannot be refreshed after that transaction: a revoke/restart winning
 * the network race must invalidate this exact, one-use authorization. */
export function terminalGrant(prepared: TerminalPrepared, scope: TaskReviewAuthority & { threadTerminal?: boolean }, lease: TerminalLease,
  operation: Exclude<TerminalOperation, 'revoke' | 'inspect'>, body = '', now = Date.now()) {
  const expiry = Date.parse(lease.expiresAt)
  if (prepared.bindingId !== scope.bindingId || !scope.sandboxId || !Number.isFinite(expiry) || expiry <= now || expiry > now + 300_000)
    throw new TerminalError('terminal_binding_changed')
  return signTerminalTicket(prepared.key, {
    version: 1, operation, boot: prepared.boot, nonce: randomUUID(), expiresAt: now + 30_000,
    bodyDigest: createHash('sha256').update(body).digest('hex'),
    sessionId: lease.id, sessionExpiresAt: Date.parse(lease.expiresAt),
    taskId: scope.taskId, runId: scope.runId, ownerId: scope.ownerId, workspaceId: scope.workspaceId,
    deviceId: scope.deviceId, repoId: scope.repoId, bindingId: scope.bindingId,
    machineEpoch: scope.machineEpoch, worktreePath: scope.worktreePath,
    credentialId: `${scope.credential.kind}:${scope.credential.id}`,
    // 'thread' lets an owner's terminal run beside the executor; review
    // terminals keep the daemon's lock + idle-receipt fence.
    control: scope.threadTerminal ? 'thread' : 'review',
  })
}

export function signTerminalTicket(key: Buffer, value: Record<string, unknown>) {
  const encoded = Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encoded}.${createHmac('sha256', key).update(encoded).digest('base64url')}`
}

/** Remote bodies are untrusted diagnostics. Only closed public codes escape. */
export async function terminalResponseError(response: Response): Promise<TerminalError> {
  let value: unknown
  if (response.body) {
    try {
      const bytes = await boundedBytes(response.body, 1024)
      if (bytes) {
        const parsed = parseJsonResult(Buffer.from(bytes).toString('utf8'))
        if (parsed.ok) value = parsed.value
      }
    } catch (error) {
      // A malformed error body never becomes user-visible text.
      console.warn('[terminal-wire] error body read failed', safeErrorSummary(error))
    }
  }
  const code = value && typeof value === 'object' && 'error' in value ? value.error : undefined
  if (typeof code === 'string' && Object.hasOwn(TERMINAL_STATUS, code)) return new TerminalError(code as keyof typeof TERMINAL_STATUS)
  return new TerminalError('terminal_unavailable', { detail: 'protocol' })
}

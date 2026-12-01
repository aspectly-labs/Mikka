import 'server-only'
import { pool } from '@/lib/db'
import { isCloudEdition } from '@/lib/edition'
import { CodedError, logCodedError } from '@mikka/protocol/coded-error'

/** A recorded pre-cutover personal resource remains externally managed on Cloud. */
export async function isExternalE2BResource(owner: string, kind: 'operation' | 'sandbox' | 'snapshot', id: string,
  database: Pick<typeof pool, 'query'> = pool): Promise<boolean> {
  if (!isCloudEdition()) return false
  const { rowCount } = await database.query(
    "SELECT 1 FROM e2b_resource_accounts WHERE kind=$1 AND id=$2 AND \"ownerId\"=$3 AND scope='personal'",
    [kind, id, owner],
  )
  return rowCount === 1
}

/**
 * Account deletion shuts down a legacy sandbox Mikka created on its owner's
 * personal E2B key (one recorded above, never anything else in that account),
 * with the stored key, before the key itself is deleted. With no usable stored
 * key (an E2BKeyError: missing, unreadable, another owner's) it never can, so it
 * does not hold the deletion: it is logged with its id (sandbox_kill_abandoned).
 * Any other failure throws, so the deletion job keeps its blocker and retries.
 * Resolves to the key's name.
 */
export async function killExternalSandbox(owner: string, sandboxId: string, options: { logFailure?: boolean } = {}): Promise<string | void> {
  const { teardownKill } = await import('@/lib/cloud-computer/workspace-teardown')
  try { return await teardownKill(owner, sandboxId) }
  catch (error) {
    const [{ sandboxGone }, { E2BKeyError }, { cleanupErrorIdentifier }] = await Promise.all([
      import('@/lib/cloud-computer/thread-machines'), import('@/lib/secrets/flag'), import('./cleanup-result')])
    if (sandboxGone(error)) return
    const reason = cleanupErrorIdentifier(error)
    if (error instanceof E2BKeyError) { logCodedError(new CodedError('sandbox_kill_abandoned', { cause: error }), { sandboxId, ownerId: owner, reason }); return }
    if (options.logFailure) logCodedError(new CodedError('sandbox_kill_failed', { cause: error }), { sandboxId, ownerId: owner, reason })
    throw error
  }
}

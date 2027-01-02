import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import type { FactoryTaskRecord } from '../../lib/factory/store'
import { publicFactorySpecification } from '../../lib/factory/spec-evidence'

/** Exercise the same preview as the desktop and web clients. */
export async function previewDigest(pool: Pool, task: FactoryTaskRecord) {
  const tx = await pool.connect()
  try {
    const plan = (await publicFactorySpecification(tx, task))?.specification
    assert.ok(plan?.digest, 'only visible, complete plan submissions are approvable')
    return plan.digest
  } finally { tx.release() }
}

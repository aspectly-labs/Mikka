import assert from 'node:assert/strict'
import type { PoolClient } from 'pg'

/** Commit after PostgreSQL returns the first session snapshot and before the
 * reader can issue another statement. Both clients use real PostgreSQL. */
export async function writeBetweenChatReads<T>(reader: PoolClient, write: () => Promise<void>, read: () => Promise<T>) {
  const original = reader.query
  let written = false
  reader.query = new Proxy(original, { apply(target, client, args) {
    const statement = typeof args[0] === 'string' ? args[0] : args[0]?.text
    const pending = Reflect.apply(target, client, args)
    if (!written && typeof statement === 'string' && /^\s*(select|with)\b/i.test(statement) && statement.includes('coordinator_sessions')) {
      written = true
      assert.ok(pending instanceof Promise, 'the real PostgreSQL read uses its Promise result')
      return pending.then(async result => { await write(); return result })
    }
    return pending
  } })
  try {
    const value = await read()
    assert.equal(written, true, 'the write interleaved after the first session snapshot')
    return value
  } finally { reader.query = original }
}

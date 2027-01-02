import "server-only";
import type { Pool, PoolClient } from "pg";
import { rollbackQuietly } from "./primitives/cleanup";

/**
 * Runs `work` in one transaction that holds a per-person, per-workspace lock, so concurrent pins
 * cannot both take the last available place. Under read committed isolation, each
 * statement after the lock sees every write committed before it was granted.
 */
export async function withListOwnerLock<T>(
  pool: Pick<Pool, "connect">,
  key: [list: string, ownerId: string, workspaceId: string],
  work: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(key)]);
    const value = await work(tx);
    await tx.query("COMMIT");
    return value;
  } catch (error) {
    await rollbackQuietly(tx, "list-owner-lock.rollback");
    throw error;
  } finally {
    tx.release();
  }
}

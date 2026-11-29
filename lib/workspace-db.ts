import 'server-only'
import { AsyncLocalStorage } from 'node:async_hooks'
import { Pool, type PoolClient } from 'pg'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import * as schema from '@/lib/db/workspace-schema'
import { workspaceDatabaseURL } from '@/lib/db/config'
import { sampleClient } from '@/lib/db/egress-sample'
import { samplePoolTransport } from '@/lib/db/transport-sample'
import { manageDatabasePool } from '@/lib/db/pool-lifecycle'
import { COMMIT_EXECUTOR, observePoolCommits } from '@/lib/db/commit-effects'
import { currentTransactionBoundary } from '@/lib/db/transaction-boundary'
import { isProductionEnv, readEnv, runtimeEnv } from '@/lib/env'

// Workspace tables live in the Marketplace database; existing auth and tasks stay in MIKKA_DATABASE_URL.
const globalDb = globalThis as unknown as { workspacePool?: Pool }
const connectionString = workspaceDatabaseURL(runtimeEnv())
const isPreview = readEnv('VERCEL_ENV') === 'preview'
const pool = isPreview
  ? new Pool({ connectionString, max: 5, connectionTimeoutMillis: 10000, idleTimeoutMillis: 20000 })
  : globalDb.workspacePool ?? new Pool({ connectionString, max: 5, connectionTimeoutMillis: 10000, idleTimeoutMillis: 20000 })
manageDatabasePool(pool)
observePoolCommits(pool)
if (!isProductionEnv() && !isPreview) globalDb.workspacePool = pool
pool.on('connect', client => sampleClient(client))
samplePoolTransport(pool, 'workspace')
const database = drizzle(pool, { schema })
type Transaction = Parameters<Parameters<typeof database.transaction>[0]>[0]
type HeldWorkspace = { client: PoolClient; transaction: Transaction; lease: { active: boolean }; boundary: object | undefined }
const heldWorkspace = new AsyncLocalStorage<HeldWorkspace>()
type HeldConnection = { client: PoolClient; database: NodePgDatabase<typeof schema>; lease: { active: boolean }; boundary: object | undefined }
const heldConnection = new AsyncLocalStorage<HeldConnection>()
const currentWorkspace = () => {
  const held = heldWorkspace.getStore()
  return held?.lease.active && held.boundary === currentTransactionBoundary() ? held : undefined
}
const currentConnection = () => {
  const held = heldConnection.getStore()
  return held?.lease.active && held.boundary === currentTransactionBoundary() ? held : undefined
}

/** Reserve capacity before an APP read takes a row lock, without starting a
 * Workspace transaction or caching authorization. Every read remains fresh. */
export async function withWorkspaceConnection<T>(work: () => Promise<T>): Promise<T> {
  if (currentWorkspace() || currentConnection()) return work()
  const client = await pool.connect()
  const lease = { active: true }
  try {
    return await heldConnection.run({ client, database: drizzle(client, { schema }), lease, boundary: currentTransactionBoundary() }, work)
  } finally {
    lease.active = false
    client.release()
  }
}

/** Deferred work keeps its database configuration, but owns a fresh transaction. */
export function withoutWorkspaceTransaction<T>(work: () => T): T {
  return heldWorkspace.exit(() => heldConnection.exit(work))
}

/** Opaque identity of this active top-level Workspace transaction. Nested
 * savepoints and parallel async branches share it; a new transaction does not. */
export function workspaceTransactionKey(): object | null {
  return currentWorkspace()?.lease ?? null
}

/** Reuse the authoritative membership transaction through composed actions.
 * A second checkout while every pool connection holds a membership lock can
 * deadlock concurrent task creation. Nested writes are ordinary savepoints. */
async function transaction<T>(work: (tx: Transaction) => Promise<T>, config?: Parameters<typeof database.transaction>[1]): Promise<T> {
  const current = currentWorkspace()
  if (current) return current.transaction.transaction(tx => heldWorkspace.run({ ...current, transaction: tx }, () => work(tx)))
  const reserved = currentConnection()
  const client = reserved?.client ?? await pool.connect()
  const lease = { active: true }
  try {
    // Commit effects must not inherit the outer read reservation after this
    // transaction's lease expires. They acquire their own connection.
    return await heldConnection.exit(() => drizzle(client, { schema }).transaction(tx => heldWorkspace.run({ client, transaction: tx, lease, boundary: currentTransactionBoundary() }, async () => {
      try { return await work(tx) }
      // Commit observers run before Drizzle resolves transaction(). An effect
      // starting another transaction must not issue SAVEPOINT after COMMIT.
      finally { lease.active = false }
    }), config))
  } finally {
    // A scheduled after-commit callback can retain AsyncLocalStorage. It must
    // use a fresh checkout after this connection has been returned to the pool.
    lease.active = false
    if (!reserved) client.release()
  }
}

export const workspaceDb = new Proxy(database, {
  get(target, property) {
    if (property === 'transaction') return transaction
    const current = currentWorkspace()?.transaction ?? currentConnection()?.database ?? target
    const value = Reflect.get(current, property, current)
    return typeof value === 'function' ? value.bind(current) : value
  },
})

// Existing pool identity, with raw reads on the same pinned transaction.
export const workspacePool = new Proxy(pool, {
  get(target, property) {
    const current = currentWorkspace()?.client ?? currentConnection()?.client
    if (property === COMMIT_EXECUTOR) return current ?? target
    if (property === 'query' && current) return current.query.bind(current)
    const value = Reflect.get(target, property, target)
    return typeof value === 'function' ? value.bind(target) : value
  },
})


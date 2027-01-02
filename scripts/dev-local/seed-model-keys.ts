/** One explicit dev:local fixture. The owning stack runs this command on demand. */
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { FAKE_MODEL_KEY } from '../../tests/fakes/litellm.mjs'
import { devLocalDatabaseEnv } from './guard.mjs'
import { grantLocalCredits, LOCAL_GITHUB_ACCOUNT_ID } from './services.mjs'
import { installDevLocalTransport } from './transport.mjs'
import type { OrderChange } from '@/lib/model-order'
import { entryKey, type OrderEntry, type OrderHarness } from '@/lib/model-order-plan'

/** The next production writer change that puts the first reported API-key model at
 * dispatch position zero. `bot_model_choices` is only Bot chat preference; this
 * action is the separate coding-run model-order preference. */
export function modelOrderSeedAction(order: { customized: boolean; preferredHarness: OrderHarness; entries: Pick<OrderEntry, 'id' | 'harness' | 'model' | 'source'>[] }, keyId: string, model: string): OrderChange | null {
  if (order.customized) return null
  const desired = { harness: order.preferredHarness, model, source: { kind: 'api_key' as const, keyId } }
  const key = entryKey(desired)
  if (order.entries[0] && entryKey(order.entries[0]) === key) return null
  const existing = order.entries.find(entry => entryKey(entry) === key)
  if (!existing) return { kind: 'add', entries: [desired], at: 0 }
  return { kind: 'reorder', ids: [existing.id, ...order.entries.filter(entry => entry.id !== existing.id).map(entry => entry.id)] }
}

/** Close DB pools and the global undici dispatcher so keepalive sockets do not keep the CLI alive. */
export async function closeSetupResources(closers: readonly (() => Promise<unknown>)[]) {
  await Promise.allSettled([
    ...closers.map(close => Promise.resolve().then(close)),
    import('undici').then(({ getGlobalDispatcher }) => getGlobalDispatcher().close()),
  ])
}

async function setup(ownerId: string, workspaceId: string) {
  Object.assign(process.env, devLocalDatabaseEnv(process.env))
  installDevLocalTransport()
  const { workspaceDb, workspacePool } = await import('@/lib/workspace-db')
  const { pool } = await import('@/lib/db')
  try {
    await workspaceDb.transaction(async () => {
      // Protect membership throughout setup and serialize creation of personal
      // keys even when two workspaces are selected at the same time.
      const owner = await workspacePool.query(`SELECT pg_advisory_xact_lock(hashtextextended('dev-local:' || w."userId",0))
        FROM mikka_workspaces w JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m."userId"=w."userId"
        WHERE w."userId"=$1 AND w.id=$2 AND m.status='active' FOR SHARE`, [ownerId, workspaceId])
      assert.ok(owner.rowCount, 'An active workspace owner is required')
      const { linkedGitHubAccountId } = await import('@/lib/github/repository-installation')
      if (!await linkedGitHubAccountId(ownerId)) {
        const { saveGitHubConnection } = await import('@/lib/github/connection')
        await saveGitHubConnection(ownerId, {
          githubAccountId: LOCAL_GITHUB_ACCOUNT_ID, githubLogin: `mvp-owner-${LOCAL_GITHUB_ACCOUNT_ID}`,
        }, { access_token: 'mikka-local-synthetic-user-token' })
      }

      const { addApiKey, setBotApiKeyChoice } = await import('@/lib/model-api-keys')
      const { changeOrder, readOrder } = await import('@/lib/model-order')
      const scope = { ownerId, workspaceId }
      const name = 'dev:local fixture'
      const { rows: [existing] } = await pool.query<{ id: string; models: string[] }>(
        `SELECT id,models FROM model_api_keys WHERE "ownerId"=$1 AND provider='deepseek' AND name=$2 AND last4=$3`,
        [ownerId, name, FAKE_MODEL_KEY.slice(-4)])
      const key = existing ?? await addApiKey(pool, ownerId, { provider: 'deepseek', apiKey: FAKE_MODEL_KEY, name })
      const [model] = key.models
      assert.ok(model, 'The fixture returned no models')
      const action = modelOrderSeedAction(await readOrder(pool, scope), key.id, model)
      if (action) await changeOrder(pool, scope, action)

      const bots = await pool.query<{ id: string | null }>(`SELECT id FROM (
          SELECT NULL::uuid AS id UNION ALL SELECT id FROM bots WHERE "ownerId"=$1 AND "workspaceId"=$2
        ) b WHERE NOT EXISTS (SELECT 1 FROM bot_model_choices c WHERE c."ownerId"=$1 AND c."workspaceId"=$2
          AND c."botKey"=COALESCE(b.id::text,'coordinator'))`, [ownerId, workspaceId])
      for (const { id } of bots.rows) await setBotApiKeyChoice(pool, scope, id, key.id, model)
      await grantLocalCredits(pool, workspaceId)
    })
  } finally {
    await closeSetupResources([() => workspacePool.end(), () => pool.end()])
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await setup(process.argv[2], process.argv[3])
  process.exit(0)
}

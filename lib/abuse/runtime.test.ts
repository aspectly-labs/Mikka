import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'
const verifiedRows = new Set<string>()
const legacyRows = new Set<string>()
const queries: string[] = []
const verifyCalls: string[] = []
const query = async (sql: string, values: unknown[]) => {
  queries.push(sql)
  const ids = Array.isArray(values[0]) ? values[0] as string[] : [values[0] as string]
  if (sql.includes('FROM hosted_verifications')) return { rowCount: ids.filter(id => verifiedRows.has(id)).length, rows: [] }
  if (sql.includes('FROM hosted_legacy_workspaces')) return { rowCount: ids.filter(id => legacyRows.has(id)).length, rows: [] }
  return { rowCount: 0, rows: [] }
}
mock.module(new URL('../db/index.ts', import.meta.url).href, { namedExports: { pool: { query } } })
mock.module(new URL('../workspace-db.ts', import.meta.url).href, { namedExports: { workspacePool: { query } } })
mock.module(new URL('../edition.ts', import.meta.url).href, { namedExports: { isCloudEdition: () => true } })
mock.module(new URL('../governance/hosted-quota.ts', import.meta.url).href, { namedExports: { acquireHostedQuota: async () => undefined } })
mock.module(new URL('./store.ts', import.meta.url).href, {
  namedExports: {
    HostedUsageStore: class {
      metered = true
      async verify(workspaceId: string) { verifyCalls.push(workspaceId); verifiedRows.add(workspaceId); return true }
    },
  },
})
let runtime: typeof import('./runtime')
before(async () => { runtime = await import('./runtime') })
beforeEach(() => { verifiedRows.clear(); legacyRows.clear(); queries.length = 0; verifyCalls.length = 0 })

test('a verified workspace is answered by one read, without a verification transaction', async () => {
  legacyRows.add('legacy')
  verifiedRows.add('legacy')
  await runtime.ensureLegacyVerification('legacy')
  assert.deepEqual(verifyCalls, [])
  assert.equal(queries.length, 1)
})

test('an unverified legacy workspace is verified once, then only read', async () => {
  legacyRows.add('legacy')
  await runtime.ensureLegacyVerification('legacy')
  await runtime.ensureLegacyVerification('legacy')
  assert.deepEqual(verifyCalls, ['legacy'])
})

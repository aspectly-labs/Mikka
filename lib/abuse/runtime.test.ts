import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'

const verified = new Set<string>()
const legacy = new Set<string>()
const workspaces = new Map<string, { userId: string; kind: string }>()
const queries: string[] = []
const verifyCalls: Array<[string, string | null, string | null]> = []
const savedEdition = process.env.MIKKA_EDITION

mock.module(new URL('../db/index.ts', import.meta.url).href, {
  namedExports: {
    pool: {
      query: async (sql: string, values: unknown[] = []) => {
        queries.push(sql)
        if (sql.includes('FROM hosted_verifications WHERE "workspaceId"=$1')) {
          return { rowCount: verified.has(String(values[0])) ? 1 : 0, rows: [] }
        }
        if (sql.includes('FROM hosted_verifications WHERE "workspaceId"=ANY($1::uuid[])')) {
          const ids = (values[0] as string[]) ?? []
          return { rowCount: ids.some(id => verified.has(id)) ? 1 : 0, rows: [] }
        }
        throw new Error(`unexpected pool query: ${sql}`)
      },
    },
  },
})

mock.module(new URL('../workspace-db.ts', import.meta.url).href, {
  namedExports: {
    workspacePool: {
      query: async (sql: string, values: unknown[] = []) => {
        queries.push(sql)
        if (sql.includes('FROM hosted_legacy_workspaces WHERE "workspaceId"=$1')) {
          return { rowCount: legacy.has(String(values[0])) ? 1 : 0, rows: [] }
        }
        if (sql.includes('FROM hosted_legacy_workspaces WHERE "workspaceId"=ANY($1::uuid[])')) {
          const ids = (values[0] as string[]) ?? []
          return { rowCount: ids.some(id => legacy.has(id)) ? 1 : 0, rows: [] }
        }
        if (sql.includes('SELECT "userId",kind FROM mikka_workspaces WHERE id=$1')) {
          const row = workspaces.get(String(values[0]))
          return { rowCount: row ? 1 : 0, rows: row ? [row] : [] }
        }
        if (sql.includes('SELECT id FROM mikka_workspaces WHERE "userId"=$1 AND id<>$2')) {
          const rows = [...workspaces.entries()]
            .filter(([id, row]) => row.userId === String(values[0]) && id !== String(values[1]))
            .map(([id]) => ({ id }))
          return { rowCount: rows.length, rows }
        }
        throw new Error(`unexpected workspacePool query: ${sql}`)
      },
    },
  },
})

mock.module(new URL('./store.ts', import.meta.url).href, {
  namedExports: {
    HostedUsageStore: class {
      readonly metered: boolean
      constructor(_pool: unknown, options: { metered: boolean }) {
        this.metered = options.metered
      }
      async verify(workspaceId: string, customerId: string | null, fingerprint: string | null) {
        verifyCalls.push([workspaceId, customerId, fingerprint])
        verified.add(workspaceId)
        return true
      }
      async canUseMikkaPaid() {
        return { verified: true, free: 0, plan: 0, purchased: 0 }
      }
    },
  },
})

mock.module(new URL('../governance/hosted-quota.ts', import.meta.url).href, {
  namedExports: { acquireHostedQuota: async () => ({}) },
})
mock.module(new URL('../billing/stripe-meter-settlement.ts', import.meta.url).href, {
  namedExports: { createProductionStripeMeterSettler: () => async () => {} },
})

let runtime: typeof import('./runtime')
before(async () => {
  process.env.MIKKA_EDITION = 'cloud'
  runtime = await import('./runtime')
})
after(() => {
  if (savedEdition === undefined) delete process.env.MIKKA_EDITION
  else process.env.MIKKA_EDITION = savedEdition
})
beforeEach(() => {
  verified.clear()
  legacy.clear()
  workspaces.clear()
  queries.length = 0
  verifyCalls.length = 0
})

test('ensureLegacyVerification short-circuits on already-verified legacy workspaces without writing', async () => {
  verified.add('ws-legacy')
  legacy.add('ws-legacy')
  await runtime.ensureLegacyVerification('ws-legacy')
  assert.equal(queries.length, 1)
  assert.match(queries[0], /FROM hosted_verifications/)
  assert.deepEqual(verifyCalls, [])
})

test('ensureLegacyVerification verifies an unverified legacy workspace once', async () => {
  legacy.add('ws-legacy')
  await runtime.ensureLegacyVerification('ws-legacy')
  assert.deepEqual(verifyCalls, [['ws-legacy', null, null]])
})

test('ensureLegacyVerification carries verification from another workspace owned by the same user to a personal workspace', async () => {
  workspaces.set('ws-personal', { userId: 'u-1', kind: 'personal' })
  workspaces.set('ws-team', { userId: 'u-1', kind: 'team' })
  verified.add('ws-team')
  await runtime.ensureLegacyVerification('ws-personal')
  assert.deepEqual(verifyCalls, [['ws-personal', null, null]])
})

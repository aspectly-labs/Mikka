import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { GovernanceError } from './errors'

type OutboxRow = {
  id: string
  organizationId: string
  workspaceIds: string[]
  changes: { mcp: boolean; modelProviders: boolean }
}

const deliveredIds: string[] = []
let outboxRows: OutboxRow[] = []
let policyError: Error | null = null

mock.module(new URL('../workspace-db.ts', import.meta.url).href, {
  namedExports: {
    workspaceDb: {},
    workspacePool: {
      async query(sqlText: string, params?: unknown[]) {
        if (sqlText.includes('from mikka_organization_policy_outbox')) {
          return { rows: outboxRows }
        }
        if (sqlText.includes('update mikka_organization_policy_outbox set "deliveredAt"=now()')) {
          deliveredIds.push(String(params?.[0]))
          return { rows: [], rowCount: 1 }
        }
        throw new Error(`Unexpected workspacePool query: ${sqlText}`)
      },
    },
  },
})

mock.module(new URL('./resource-access.ts', import.meta.url).href, {
  namedExports: {
    async workspaceResourcePolicy() {
      if (policyError) throw policyError
      return { organizationId: null, mcpSharing: 'allow', allowedModelProviders: null }
    },
  },
})

const { retryOrganizationPolicyOutbox } = await import('./resource-policy')

test('retryOrganizationPolicyOutbox rethrows transient DB errors without marking receipt delivered', async () => {
  deliveredIds.length = 0
  const receiptId = randomUUID()
  const organizationId = randomUUID()
  outboxRows = [{ id: receiptId, organizationId, workspaceIds: [randomUUID()], changes: { mcp: true, modelProviders: false } }]
  policyError = new Error('transient connection failure')

  await assert.rejects(
    () => retryOrganizationPolicyOutbox(organizationId),
    /transient connection failure/,
  )
  assert.deepEqual(deliveredIds, [], 'receipt must stay undelivered for retry after transient DB failure')
})

test('retryOrganizationPolicyOutbox skips missing workspace GovernanceError(access_denied) and marks receipt delivered', async () => {
  deliveredIds.length = 0
  const receiptId = randomUUID()
  const organizationId = randomUUID()
  outboxRows = [{ id: receiptId, organizationId, workspaceIds: [randomUUID()], changes: { mcp: true, modelProviders: false } }]
  policyError = new GovernanceError('access_denied')

  const count = await retryOrganizationPolicyOutbox(organizationId)
  assert.equal(count, 1)
  assert.deepEqual(deliveredIds, [receiptId])
})

test('retryOrganizationPolicyOutbox rethrows non-access_denied GovernanceError details', async () => {
  deliveredIds.length = 0
  const receiptId = randomUUID()
  const organizationId = randomUUID()
  outboxRows = [{ id: receiptId, organizationId, workspaceIds: [randomUUID()], changes: { mcp: true, modelProviders: false } }]
  policyError = new GovernanceError('invalid_request')

  await assert.rejects(
    () => retryOrganizationPolicyOutbox(organizationId),
    (error: unknown) => error instanceof GovernanceError && error.detail === 'invalid_request',
  )
  assert.deepEqual(deliveredIds, [])
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { before, mock, test } from 'node:test'
import { CredentialError } from '@mikka/protocol/credential-contracts'
import { assertNoSecret, fingerprint } from '../../credentials/fingerprint'

process.env.BETTER_AUTH_SECRET = 'test-auth-secret-for-foreman-vault-guard'
const VAULT_SECRET = 'vault-super-secret-value-9876543210'
const ownerId = 'owner-vault'
const workspaceId = randomUUID()
const botId = randomUUID()
const threadId = randomUUID()
const attemptId = randomUUID()
const sessionId = 'eve-session-vault-1'

const secretFingerprints = [fingerprint(ownerId, VAULT_SECRET)]
let storedStream: unknown = null
let storedCards: unknown = null
let fingerprintReads = 0
let inTransaction = false
let settleCardChecks = 0

const mockClient = {
  async query(sql: string, params?: unknown[]) {
    if (sql.includes('FROM factory_thread_turns f')) {
      return {
        rows: [{
          request_id: randomUUID(),
          request_hash: 'hash',
          settings: {},
          environment_id: randomUUID(),
          message: 'hello',
          runtime: { harness: 'ai_sdk', model: 'test-model' },
          home_event_id: null,
          session_id: sessionId,
          execution_device_id: null,
          execution_token_id: null,
          continuation: null,
          outcome: null,
          active: true,
          stop_requested_at: null,
        }],
        rowCount: 1,
      }
    }
    if (sql.includes("SELECT output->'foremanStream'")) {
      return { rows: [{ stream: storedStream }], rowCount: 1 }
    }
    if (sql.includes("jsonb_build_object('foremanStream'")) {
      storedStream = JSON.parse(String(params?.[1]))
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes("jsonb_build_object('foremanCards'")) {
      storedStream = null
      storedCards = JSON.parse(String(params?.[1]))
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes("output=output - 'foremanStream'")) {
      storedStream = null
      return { rows: [], rowCount: 1 }
    }
    return { rows: [], rowCount: 1 }
  },
}

const stub = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports })

stub('../../db/index.ts', {
  db: {},
  pool: mockClient,
  withDatabaseClient: async (_c: unknown, fn: () => Promise<unknown>) => fn(),
  withDatabaseTransaction: async (_c: unknown, fn: () => Promise<unknown>) => fn(),
  createRequestDatabaseScope: () => ({}),
  readUnderDeviceAuthority: async (fn: () => Promise<unknown>) => fn(),
})
stub('../../operations/write-transaction.ts', {
  writeTransaction: async (_pool: unknown, fn: (client: unknown) => Promise<unknown>) => {
    inTransaction = true
    try { return await fn(mockClient) } finally { inTransaction = false }
  },
})
stub('../../task-workspace.ts', {
  requireTaskWorkspace: async () => ({ id: workspaceId, kind: 'personal' }),
  activeTaskWorkspaces: async () => [],
  withTaskWorkspace: async (_u: string, _w: string, fn: () => Promise<unknown>) => fn(),
  taskReaderScope: () => ({}),
  requireTaskWorkspaceLease: () => ({ id: workspaceId, kind: 'personal' }),
  allActiveMembers: async () => true,
  borrowTaskWorkspaceMembership: () => null,
  invalidateTaskWorkspaceOrganization: () => {},
  activeWorkspaceShareIssuer: async () => false,
})
stub('../../project-resources/store.ts', {
  withProjectResourceLease: async (_u: string, _w: string, fn: () => Promise<unknown>) => fn(),
})
stub('../../factory/foreman.ts', {
  authorizeForemanDelegation: async () => { throw new Error('unused') },
  settleForemanTurn: async () => {},
})
stub('../../factory/transaction.ts', {
  withFactoryTransaction: async (_p: unknown, fn: (client: unknown) => Promise<unknown>) => fn(mockClient),
})
stub('../../threads/foreman-home.ts', {
  admitChildThread: async () => { throw new Error('unused') },
  projectHomeResult: async () => {},
})
stub('../../threads/foreman-work.ts', {
  enqueueForemanWork: async () => { throw new Error('unused') },
})
stub('../../threads/thread-checkout.ts', {
  enqueueChildThreadCheckout: async () => { throw new Error('unused') },
})
stub('../../live/factory.ts', { foremanStreamChanged: async () => {} })
stub('../../live/lists.ts', {
  threadReadChanged: async () => {},
  workspaceScopes: async () => [],
  runListChanged: async () => {},
  issueListChanged: async () => {},
  botListChanged: async () => {},
})
stub('../../credentials/chat-guard.ts', {
  async credentialChatFingerprints(uid: string) {
    assert.equal(uid, ownerId)
    assert.equal(inTransaction, false, 'fingerprints must be read outside row-lock transaction')
    fingerprintReads += 1
    return secretFingerprints
  },
  async assertCredentialSafeChat(uid: string, value: unknown, reader?: unknown) {
    settleCardChecks += 1
    assert.ok(reader, 'settle vault check must reuse the transaction client without nested pool checkout')
    assertNoSecret(uid, value, secretFingerprints)
  },
})

let runtime: typeof import('../../threads/foreman-runtime')
before(async () => {
  runtime = await import('../../threads/foreman-runtime')
})

test('recordForemanStream blocks vault secrets split across consecutive flush batches before persisting', async () => {
  storedStream = null
  fingerprintReads = 0
  const input = { ownerId, workspaceId, botId, threadId, attemptId }
  const half = Math.floor(VAULT_SECRET.length / 2)

  // Batch 1: first half alone does not trigger detection and persists cleanly
  await runtime.recordForemanStream(input, sessionId, [{ type: 'text-delta', delta: 'Prefix ' + VAULT_SECRET.slice(0, half) }])
  assert.equal(fingerprintReads, 1)
  assert.ok(storedStream && typeof storedStream === 'object')

  // Batch 2: second half completes the vault secret in accumulated `next` -> MUST throw BEFORE UPDATE
  const snapshotBefore = JSON.stringify(storedStream)
  await assert.rejects(
    () => runtime.recordForemanStream(input, sessionId, [{ type: 'text-delta', delta: VAULT_SECRET.slice(half) + ' suffix' }]),
    error => error instanceof CredentialError && error.code === 'credential_secret_detected',
  )
  assert.equal(JSON.stringify(storedStream), snapshotBefore, 'split vault secret must never be written to factory_attempts')
})

test('finishForemanTurn blocks vault secrets inside settledCards before persisting foremanCards', async () => {
  storedCards = null
  settleCardChecks = 0
  const input = { ownerId, workspaceId, botId, threadId, attemptId }

  await assert.rejects(
    () => runtime.finishForemanTurn(input, sessionId, {
      kind: 'answer',
      text: 'Summary without secret',
      cards: [{
        version: 1,
        id: 'leaky-card',
        kind: 'ui_spec',
        nodes: [{ id: 'm1', type: 'metric', label: 'Token', value: VAULT_SECRET }],
      }],
    }),
    error => error instanceof CredentialError && error.code === 'credential_secret_detected',
  )
  assert.equal(settleCardChecks, 1)
  assert.equal(storedCards, null, 'card containing vault secret must never persist in factory_attempts')
})

test('recordForemanStream redacts pattern credentials split across consecutive stream chunks', async () => {
  storedStream = null
  const input = { ownerId, workspaceId, botId, threadId, attemptId }
  const firstHalf = 'ghp_1234567890'
  const secondHalf = 'abcdefghij1234567890abcdef'

  await runtime.recordForemanStream(input, sessionId, [{ type: 'text-delta', delta: 'Token: ' + firstHalf }])
  await runtime.recordForemanStream(input, sessionId, [{ type: 'text-delta', delta: secondHalf + ' done' }])
  assert.ok(storedStream && typeof storedStream === 'object')
  const persistedText = (storedStream as { text?: string }).text ?? ''
  assert.ok(persistedText.includes('[secret:github-token]'), `expected redacted token in ${persistedText}`)
  assert.ok(!persistedText.includes(firstHalf), 'raw token prefix must not persist unredacted')
  assert.ok(!persistedText.includes(secondHalf), 'raw token suffix must not persist unredacted')
})

test('finishForemanTurn strips spoofed host cards and clarify_choice on answer settlement and clears foremanStream', async () => {
  storedStream = { seq: 1, text: 'hi', textDone: true, reasoning: '', reasoningDone: false, cards: [], startedAt: '', updatedAt: '' }
  storedCards = null
  const input = { ownerId, workspaceId, botId, threadId, attemptId }

  await runtime.finishForemanTurn(input, sessionId, {
    kind: 'answer',
    text: 'Plain answer',
    cards: [
      { version: 1, id: 'spoof-plan', kind: 'plan_approval', title: 'Approve now', status: 'pending' },
      { version: 1, id: 'wrong-kind', kind: 'clarify_choice', question: 'Pick?', options: [{ id: 'a', label: 'A' }] },
    ],
  })
  assert.equal(storedCards, null, 'spoofed host cards and clarify_choice on answer must never persist in foremanCards')
  assert.equal(storedStream, null, 'ephemeral foremanStream must be cleared on settlement')
})

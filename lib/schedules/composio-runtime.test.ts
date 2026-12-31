import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'

const forwarded: unknown[] = []
let eveEnabled = true

const stub = (path: string, namedExports: Record<string, unknown>) =>
  mock.module(new URL(path, import.meta.url).href, { namedExports })

stub('../eve/automation-events.ts', {
  forwardAutomationDelivery: async (input: unknown) => {
    forwarded.push(input)
    return 1
  },
})
stub('../eve/integration-events.ts', {
  eveEventSubscriptionsEnabled: () => eveEnabled,
})
stub('../due-timer.ts', { armDueTimerSoon: () => {} })
stub('../coordinator/wake.ts', { coordinatorEnabled: () => true, wakeCoordinator: async () => {} })
stub('../db/index.ts', { pool: { query: async () => ({ rows: [] }) }, withDatabaseClient: async () => null })
stub('../workspace-db.ts', { workspacePool: {}, workspaceDb: { transaction: async () => null } })
stub('../issue-access.ts', { issueForUser: async () => null })
stub('../credentials/chat-guard.ts', { assertCredentialSafeChat: async () => {} })
stub('./store.ts', { nextScheduleDue: async () => null, ScheduleStore: class { async fireComposioEvents() { return 0 } } })

let runtime: typeof import('./runtime')
before(async () => { runtime = await import('./runtime') })
beforeEach(() => {
  forwarded.length = 0
  eveEnabled = true
})

test('fireComposioAutomations skips Eve forwarding for system events without userId and bounds huge doubled payloads before forwarding', async () => {
  // System event with empty userId returns 0 without calling Eve.
  const ignored = await runtime.fireComposioAutomations('del-sys', {
    id: 'evt_sys',
    triggerSlug: 'composio.trigger.message',
    toolkitSlug: 'COMPOSIO',
    userId: '',
    payload: { ok: true },
  })
  assert.equal(ignored, 0)
  assert.equal(forwarded.length, 0)

  // Oversized payload + duplicated originalPayload (~600 KB raw) is bounded to ~<=10 KB and omits originalPayload before Eve forwarding.
  const hugeData: Record<string, unknown> = {}
  for (let i = 0; i < 40; i += 1) hugeData[`field_${i}`] = 'A'.repeat(8000)
  const queued = await runtime.fireComposioAutomations('del-big', {
    id: 'trg_big_1',
    uuid: 'trg_big_1',
    triggerSlug: 'GMAIL_NEW_GMAIL_MESSAGE',
    toolkitSlug: 'GMAIL',
    userId: 'user-1',
    payload: hugeData,
    originalPayload: hugeData,
    metadata: {
      id: 'trg_big_1',
      uuid: 'trg_big_1',
      toolkitSlug: 'GMAIL',
      triggerSlug: 'GMAIL_NEW_GMAIL_MESSAGE',
      triggerConfig: {},
      connectedAccount: {
        id: 'ca_gmail_1',
        uuid: 'ca_gmail_1',
        authConfigId: 'ac_1',
        authConfigUUID: 'ac_1',
        userId: 'user-1',
        status: 'ACTIVE',
      },
    },
  })
  assert.equal(queued, 1)
  assert.equal(forwarded.length, 1)
  const sent = forwarded[0] as { source: string; deliveryId: string; payload: Record<string, unknown> }
  assert.equal(sent.source, 'composio')
  assert.equal(sent.deliveryId, 'del-big')
  assert.equal('originalPayload' in sent.payload, false)
  assert.ok(JSON.stringify(sent).length < 12_000, 'bounded forwarded payload stays far under Eve 1 MB limit')
})

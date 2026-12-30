import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { appWriteExamples } from '../../tests/support/app-write-examples'
import { COMPOSIO_ACTIONS, isApprovalAction } from '../composio-actions'
import type { ApprovalCall, ApprovalRecord } from '../eve/approval-bridge'
import { WRITE_ACTIONS, writeSchemas } from './write-schema'

mock.module('../db/index.ts', { namedExports: { db: {}, pool: null } })

test('GitHub only blocks an explicit workspace deny on its own key', async () => {
  const { githubCallDecision } = await import('./github-call-policy')
  const decision = (workspace: unknown) => githubCallDecision('owner', 'bot', { layers: async () => ({ workspace }) })
  for (const workspace of [null, undefined, {}, { slack: 'deny' }, { github: 'allow' }, { github: 'ask' }, Object.create({ github: 'deny' })]) {
    assert.equal(await decision(workspace), 'allow')
  }
  assert.equal(await decision({ github: 'deny' }), 'deny')
  assert.equal(await githubCallDecision('owner', null, { layers: async () => null }), 'allow')
})

test('unreadable or malformed workspace settings make GitHub policy unavailable', async () => {
  const { githubCallDecision } = await import('./github-call-policy')
  for (const workspace of [[], 'deny', { github: null }, { github: 'unknown' }, { github: 'allow', slack: 1 }]) {
    assert.equal(await githubCallDecision('owner', 'bot', { layers: async () => ({ workspace }) }), 'unavailable')
  }
  const layers = mock.fn(async () => { throw new Error('policy read failed') })
  assert.equal(await githubCallDecision('owner', 'bot', { layers }), 'unavailable')
  assert.deepEqual(layers.mock.calls[0].arguments, ['owner', 'bot'])
})

test('Eve refuses each blocked app before the account or personal writer runs', async t => {
  const records = new Map<string, ApprovalRecord>()
  const store = {
    read: async (key: string) => records.get(key) ?? null,
    prepare: async (key: string, record: ApprovalRecord) => { records.set(key, record); return record },
  }
  const check = mock.fn(async () => false)
  const write = mock.fn(() => assert.fail('blocked write reached dispatch'))
  const stub = (path: string, namedExports: Record<string, unknown>) => t.mock.module(new URL(path, import.meta.url).href, { namedExports })
  stub('../eve/approval-store.ts', { eveApprovalStore: () => store })
  stub('../app-policy/store.ts', { botMayUseApp: check })
  stub('../pending-action-store.ts', { writeAccountAction: write })
  stub('./write-runtime.ts', { personalWriteFromRun: write })
  stub('../credentials/chat-guard.ts', { assertCredentialSafeChat: async () => {} })
  const { reviewEveProductApproval, executeEveApprovedWrite } = await import('../eve/product-approval')
  for (const name of [...Object.keys(COMPOSIO_ACTIONS).filter(isApprovalAction), ...WRITE_ACTIONS]) {
    const { app, input } = appWriteExamples[name]
    const schema = isApprovalAction(name) ? COMPOSIO_ACTIONS[name].inputSchema : writeSchemas[name]
    const call: ApprovalCall = {
      ownerId: 'owner', botId: 'bot', workspaceId: 'workspace', surface: 'web', sessionId: 'session',
      turnId: 'turn', executionId: 'execution', callId: name, name, input: schema.parse(input),
    }
    await reviewEveProductApproval(call)
    assert.deepEqual(await executeEveApprovedWrite(call), { output: { error: 'integrationBlockedByWorkspace' } }, name)
    assert.deepEqual(check.mock.calls.map(item => item.arguments), [['bot', app, 'owner']], name)
    check.mock.resetCalls()
  }
  assert.equal(write.mock.callCount(), 0)
})

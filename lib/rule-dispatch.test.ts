import assert from 'node:assert/strict'
import test from 'node:test'
import { machineUnavailableCard, cloudReady } from './rule-dispatch'
import { modelUnavailableCard } from './model-dispatch'
import { ownE2BKeyReadySql } from './secrets/e2b-owner-sql'
import { publicE2BErrorCode } from './secrets/flag'
import { executionIdentityLabels } from './execution-identity-labels'
import { eventPrompt } from './coordinator/event-prompt'
import type { Pool } from 'pg'

function withEnv(overrides: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const saved = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const restore = () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  try {
    const out = fn()
    if (out && typeof (out as Promise<void>).then === 'function') {
      return (out as Promise<void>).finally(restore)
    }
    restore()
    return out
  } catch (error) {
    restore()
    throw error
  }
}

test('official Cloud edition disables BYO E2B prompts, SQL lookups, error leakage, and identity queries', async () => {
  await withEnv({ MIKKA_EDITION: 'cloud', E2B_API_KEY: 'managed-official-key', MIKKA_CLOUD_COMPUTER_TASKS: '1', MIKKA_BYOS_ENABLED: '1' }, async () => {
    const machineCard = machineUnavailableCard()
    assert.deepEqual(machineCard.options.map(option => option.action), ['connectServer'])
    assert.equal(machineCard.description.includes('E2B'), false)

    const cloudModelCard = modelUnavailableCard('cloudNotConfigured')
    assert.deepEqual(cloudModelCard.options.map(option => option.action), ['modelSettings'])
    assert.equal(cloudModelCard.description, '云端暂时无法启动')

    const noDeviceCard = modelUnavailableCard('noDevice', undefined, { offerE2B: true })
    assert.deepEqual(noDeviceCard.options.map(option => option.action), ['connectServer', 'modelSettings'])

    const sql = ownE2BKeyReadySql('$3::text')
    assert.equal(sql.includes('user_e2b_keys'), false)
    assert.equal(sql.includes('workspace_e2b_keys'), false)
    assert.match(sql, /TRUE/)

    assert.equal(publicE2BErrorCode('e2b_key_missing'), 'e2b_unavailable')
    assert.equal(publicE2BErrorCode('e2b_key_invalid'), 'e2b_unavailable')
    assert.equal(publicE2BErrorCode('e2b_limit_reached'), 'e2b_limit_reached')

    const prompt = eventPrompt({
      kind: 'run_dispatch_failed',
      issueId: null,
      runId: 'run-1',
      payload: { taskId: 'task-1', deviceId: 'dev-1', reasonCode: 'offline' },
    })
    assert.equal(prompt.includes('E2B'), false)

    const executedSql: string[] = []
    const ready = await cloudReady(
      {
        query: (async (text: string) => {
          executedSql.push(text)
          return { rowCount: 1, rows: [{}] }
        }) as unknown as Pool['query'],
      },
      { ownerId: 'user-1', workspaceId: '00000000-0000-0000-0000-000000000001', botId: null, harness: 'codex' },
    )
    assert.equal(ready, true)
    assert.equal(executedSql.some(text => text.includes('user_e2b_keys')), false)

    const labelSql: string[] = []
    const stubPool = {
      query: async (text: string) => {
        labelSql.push(text)
        return { rows: [] }
      },
    } as unknown as Pool
    const labels = await executionIdentityLabels(stubPool, stubPool, 'user-1', {
      version: 1,
      workspaceId: '00000000-0000-0000-0000-000000000001',
      botId: null,
      requester: 'user-1',
      botOwner: 'user-1',
      executionPrincipal: 'user-1',
      outputOwner: 'user-1',
      personalResourcePolicy: 'requester_only',
      resourceBindings: [{ kind: 'e2b', id: 'legacy-e2b', ownerId: 'user-1', access: 'owner' }],
      billingAccount: {
        model: { kind: 'api_key', resourceId: '00000000-0000-0000-0000-000000000002', ownerId: 'user-1', amount: 'provider_unknown' },
        runtime: { kind: 'e2b', resourceId: 'legacy-e2b', ownerId: 'user-1', amount: 'provider_unknown' },
      },
    })
    assert.equal(labels.e2b, null)
    assert.equal(labelSql.some(text => text.includes('user_e2b_keys')), false)
  })

  await withEnv({ MIKKA_EDITION: 'cloud', E2B_API_KEY: undefined }, () => {
    const sql = ownE2BKeyReadySql('$3::text')
    assert.equal(sql.includes('user_e2b_keys'), false)
    assert.match(sql, /FALSE/)
  })
})

test('self-hosted edition retains BYO E2B options when unmanaged and ignores user_e2b_keys when managed key is set', async () => {
  await withEnv({ MIKKA_EDITION: 'community', E2B_API_KEY: undefined }, () => {
    const machineCard = machineUnavailableCard()
    assert.deepEqual(machineCard.options.map(option => option.action), ['connectServer', 'e2bKey'])

    const cloudModelCard = modelUnavailableCard('cloudNotConfigured')
    assert.deepEqual(cloudModelCard.options.map(option => option.action), ['e2bKey', 'modelSettings'])
    assert.equal(cloudModelCard.description, '云端还没有 E2B Key')

    const noDeviceCard = modelUnavailableCard('noDevice', undefined, { offerE2B: true })
    assert.deepEqual(noDeviceCard.options.map(option => option.action), ['connectServer', 'e2bKey', 'modelSettings'])

    const sql = ownE2BKeyReadySql('$3::text')
    assert.equal(sql.includes('user_e2b_keys'), true)
    assert.equal(sql.includes('lastErrorCode'), true)

    assert.equal(publicE2BErrorCode('e2b_key_missing'), 'e2b_key_missing')
    assert.equal(publicE2BErrorCode('e2b_key_invalid'), 'e2b_key_invalid')

    const prompt = eventPrompt({
      kind: 'run_dispatch_failed',
      issueId: null,
      runId: 'run-1',
      payload: { taskId: 'task-1', deviceId: 'dev-1', reasonCode: 'offline' },
    })
    assert.match(prompt, /E2B key/)
  })

  await withEnv({ MIKKA_EDITION: 'community', E2B_API_KEY: 'managed-self-hosted-key' }, () => {
    const sql = ownE2BKeyReadySql('$3::text')
    assert.equal(sql.includes('user_e2b_keys'), false)
    assert.match(sql, /TRUE/)
  })
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { AgentProfileError } from './agent-profile-definition'
import { routeSchema } from './contract'
import { buildFactoryExecutionEnvelope } from './execution-envelope'
import { assertReviewDevice } from './review-device'

const task = {
  id: randomUUID(), userId: 'owner', workspaceId: randomUUID(), stage: 'execute' as const,
  route: routeSchema.parse({
    issueId: randomUUID(), eventId: randomUUID(), sourceEventId: randomUUID(),
    outcome: 'pull_request', rationale: 'Implement a change',
  }),
}
const repo = randomUUID()
const authority = { readOnly: false }
function db(query: (statement: string, values: unknown[]) => unknown[]) {
  return { query: async (statement: string, values: unknown[]) => ({ rows: query(statement, values) }) } as Pick<PoolClient, 'query'>
}

test('a plan, a read-only first pass, a direct answer and direct file delivery need no reviewer device', async () => {
  const untouched = db(() => assert.fail('a review prerequisite was queried'))
  await assertReviewDevice(untouched, { ...task, stage: 'spec' }, repo, authority)
  await assertReviewDevice(untouched, task, repo, { readOnly: true })
  await assertReviewDevice(untouched, { ...task, route: { ...task.route, outcome: 'answer' } }, repo, authority)
  const envelope = buildFactoryExecutionEnvelope({
    entrypoint: 'thread', issueId: null, requestedOutcome: 'deliverable', hasRepository: false,
  })
  await assertReviewDevice(untouched, { ...task, route: { ...task.route, outcome: envelope.outcome } }, repo, { ...authority, envelope })
})

test('an already reviewed change follows the Blueprint without checking new reviewer preferences', async () => {
  const reviewed = db((sql, values) => {
    assert.match(sql, /factory_attempts/)
    assert.deepEqual(values, [task.id])
    return [{ reviewed: true }]
  })
  await assertReviewDevice(reviewed, task, repo, authority)
})

test('a configured cloud reviewer keeps the cloud evidence checks, with no local device restriction', async () => {
  const cloud = db((sql, values) => {
    if (sql.includes('factory_attempts')) return [{ reviewed: false }]
    assert.match(sql, /factory_worker_routes/)
    assert.deepEqual(values, [task.userId, task.workspaceId, 'reviewer'])
    return [{ id: 'reviewer', version: 2, routing: {
      place: 'cloud', harness: 'codex', model: 'fixture', source: { kind: 'api_key', keyId: randomUUID() },
    } }]
  })
  await assertReviewDevice(cloud, task, repo, authority)
})

test('Factory actions return an actionable conflict for setup failures without exposing other errors', async t => {
  const run = (_user: unknown, work: () => Promise<Response>) => work()
  t.mock.module('@/lib/acting-user', { namedExports: { actAs: run } })
  t.mock.module('./workspace-reader', { namedExports: { withFactoryMembership: run, withFactoryWorkspace: run } })
  const { factoryHumanWorkspaceResponse } = await import('./workspace-http')
  const request = (error: Error) => factoryHumanWorkspaceResponse({ id: task.userId }, async () => { throw error })
  for (const code of ['executionReviewDeviceMismatch', 'workerSetupRequired']) {
    const response = await request(new AgentProfileError(code))
    assert.equal(response.status, 409)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(await response.json(), { error: code })
  }
  const unrelated = new Error('workerSetupRequired')
  await assert.rejects(request(unrelated), error => error === unrelated)
})

test('a Bot with a custom defaultReviewerId checks that reviewer device instead of built-in reviewer', async () => {
  const botId = randomUUID()
  const customReviewerId = randomUUID()
  const reviewDeviceId = randomUUID()
  const producerDeviceId = randomUUID()
  const mockDb = db((sql, values) => {
    if (sql.includes('factory_attempts')) return [{ reviewed: false }]
    if (sql.includes('defaultReviewerId')) {
      assert.equal(values[0], botId)
      return [{
        alias: null, environmentId: null, crewTarget: null, defaultAgent: null,
        defaultProfileId: null, defaultPlannerId: null, defaultReviewerId: customReviewerId,
        runsOn: null, instructions: '', effort: null,
      }]
    }
    if (sql.includes('factory_worker_routes')) {
      assert.deepEqual(values, [task.userId, task.workspaceId, customReviewerId])
      return [{
        id: customReviewerId, version: 2, routing: {
          place: 'device', deviceId: reviewDeviceId, agentId: randomUUID(),
          harness: 'codex', model: 'fixture', source: { kind: 'api_key', keyId: randomUUID() },
        },
      }]
    }
    assert.match(sql, /device_repos/)
    return [{ deviceId: producerDeviceId }]
  })
  await assert.rejects(
    assertReviewDevice(mockDb, { ...task, botId }, repo, authority),
    { code: 'executionReviewDeviceMismatch' },
  )
})

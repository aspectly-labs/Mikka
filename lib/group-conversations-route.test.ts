import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

let status = 200
let scheduled: string[] = []
let groupRequests: Array<Record<string, unknown>> = []
mock.module('@/lib/api-auth', { namedExports: {
  apiWorkspaceAllowed: () => true,
} })
mock.module('@/lib/db', { namedExports: { db: {}, pool: {} } })
mock.module('@/lib/workspace-db', { namedExports: { workspaceDb: {} } })
mock.module('@/lib/background', { namedExports: {
  afterJob: (label: string) => scheduled.push(label),
  runInBackground: () => {},
} })
mock.module('@/lib/group-conversations-store', { namedExports: {
  handleGroup: async (_pool: unknown, _dir: unknown, req: Record<string, unknown>) => {
    groupRequests.push(req)
    return { status, body: {} }
  },
} })
mock.module('@/lib/group-conversations-directory', { namedExports: { groupDirectory: () => async () => [] } })
mock.module('@/lib/coordinator/group-turns', { namedExports: { groupsWithPendingTurns: async () => [], processGroupTurn: async () => true } })
mock.module('@/lib/coordinator/group-factory', { namedExports: { groupsWithPendingTaskReports: async () => [], reconcileGroupTaskReports: async () => {} } })
mock.module('@/lib/coordinator/group-runtime', { namedExports: { groupRuntime: {} } })
mock.module('@/lib/coordinator/group-decision-feedback', { namedExports: { handleGroupDecisionQuality: async () => ({ status: 404, body: {} }) } })
mock.module('@/lib/coordinator/group-decision-replay-api', { namedExports: { handleGroupDecisionReplay: async () => ({ status: 404, body: {} }) } })
mock.module('@/lib/abuse/context', { namedExports: { hostedBillingScope: { run: async (_: unknown, task: () => unknown) => task() } } })
const { respondGroup } = await import('./group-conversations-route')

const session = { user: { id: 'user', name: 'User', email: 'test@example.invalid', image: null }, session: { id: 'session' }, tokenWorkspaceId: 'ws' }
const call = (method: string, idempotencyKey?: string) =>
  respondGroup(new Request('https://localhost/api/groups/conv/messages', { method }), session, 'messages', 'conv', idempotencyKey)

test('#2820: a history read never schedules group work', async () => {
  scheduled = []
  status = 200
  const result = await call('GET')
  assert.equal(result.status, 200)
  assert.deepEqual(scheduled, [])
})

test('#2820: a successful send schedules the drain and forwards Stripe Idempotency-Key', async () => {
  scheduled = []
  groupRequests = []
  status = 201
  const result = await call('POST', 'idem-group-123')
  assert.equal(result.status, 201)
  assert.deepEqual(scheduled, ['after:group-turn'])
  assert.equal(groupRequests.at(-1)?.workspaceId, 'ws')
  assert.equal(groupRequests.at(-1)?.idempotencyKey, 'idem-group-123')
})

test('#2820: a rejected send schedules nothing', async () => {
  scheduled = []
  status = 403
  const result = await call('POST')
  assert.equal(result.status, 403)
  assert.deepEqual(scheduled, [])
})

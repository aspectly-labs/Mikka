import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { AgentProfileError, type AgentProfile } from './agent-profile-definition'
import {
  handleFactoryWorkerArchive,
  handleFactoryWorkerGet,
  handleFactoryWorkerUpdate,
  handleFactoryWorkersCreate,
  handleFactoryWorkersList,
} from './worker-http'
import type { WorkerProfileStore } from './worker-service'

function makeStoredProfile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: randomUUID(),
    version: 1,
    digest: 'a'.repeat(64),
    name: 'Backend Specialist',
    description: 'Handles API refactors.',
    roles: [],
    enabled: true,
    harness: 'auto',
    model: { mode: 'inherit' },
    instructions: 'Keep SQL queries tenant-scoped.',
    skills: ['systematic-debugging'],
    icon: 'chevrons',
    color: 'teal',
    createdAt: '2026-12-28T22:00:00.000Z',
    updatedAt: '2026-12-28T22:00:00.000Z',
    archivedAt: null,
    ...overrides,
  }
}

test('workers HTTP handlers unify builtins + custom AgentProfiles with deterministic Idempotency-Key replay', async () => {
  const scope = { ownerId: 'owner-w1', workspaceId: randomUUID() }
  const custom = makeStoredProfile()
  const recordedRequestIds: Array<string | undefined> = []

  const store: WorkerProfileStore = {
    list: async () => [custom],
    get: async (_scope, id) => {
      if (id !== custom.id) throw new AgentProfileError('agentProfileNotFound', 404)
      return custom
    },
    create: async (_scope, input, requestId) => {
      recordedRequestIds.push(requestId)
      const parsed = input as Record<string, unknown>
      assert.equal('capabilityRole' in parsed, false)
      assert.equal('routing' in parsed, false)
      return makeStoredProfile({ id: requestId ?? randomUUID(), name: String(parsed.name) })
    },
    update: async (_scope, id, version, input) => {
      if (version !== custom.version) throw new AgentProfileError('agentProfileVersionConflict', 409)
      const parsed = input as Record<string, unknown>
      return makeStoredProfile({ id, version: version + 1, name: String(parsed.name) })
    },
    archive: async (_scope, id, version) => {
      if (version !== custom.version) throw new AgentProfileError('agentProfileVersionConflict', 409)
      return makeStoredProfile({ id, version: version + 1, enabled: false, archivedAt: '2026-12-28T22:30:00.000Z' })
    },
  }

  // List returns 5 builtins followed by workspace custom workers.
  const listRes = await handleFactoryWorkersList(store, scope, 'req_w_list')
  assert.equal(listRes.status, 200)
  const listBody = await listRes.json() as { workers: Array<{ id: string; kind: string }> }
  assert.equal(listBody.workers.length, 6)
  assert.deepEqual(
    listBody.workers.slice(0, 5).map(w => w.id),
    ['researcher', 'triager', 'planner', 'implementer', 'reviewer'],
  )
  assert.equal(listBody.workers[5].id, custom.id)
  assert.equal(listBody.workers[5].kind, 'custom')

  // Get works for both builtin IDs and custom UUIDs.
  const builtinGet = await handleFactoryWorkerGet(store, scope, 'implementer', 'req_w_get_b')
  assert.equal(builtinGet.status, 200)
  assert.equal(((await builtinGet.json()) as { worker: { conversationMode: string } }).worker.conversationMode, 'persistent')

  const customGet = await handleFactoryWorkerGet(store, scope, custom.id, 'req_w_get_c')
  assert.equal(customGet.status, 200)
  assert.equal(((await customGet.json()) as { worker: { id: string } }).worker.id, custom.id)

  // Create maps string Idempotency-Key deterministically to a valid RFC 4122 UUID.
  const create1 = await handleFactoryWorkersCreate(store, scope, { name: 'Data Worker', instructions: 'Run migrations.' }, 'req_w_create_1', 'idem-key-alpha')
  const create2 = await handleFactoryWorkersCreate(store, scope, { name: 'Data Worker', instructions: 'Run migrations.' }, 'req_w_create_2', 'idem-key-alpha')
  assert.equal(create1.status, 201)
  assert.equal(create2.status, 201)
  assert.equal(recordedRequestIds[0], recordedRequestIds[1])
  assert.match(recordedRequestIds[0] ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

  // Update increments version cleanly.
  const updateRes = await handleFactoryWorkerUpdate(store, scope, custom.id, { version: 1, name: 'Updated Specialist' }, 'req_w_patch')
  assert.equal(updateRes.status, 200)
  const updated = (await updateRes.json()) as { worker: { name: string; version: number } }
  assert.equal(updated.worker.name, 'Updated Specialist')
  assert.equal(updated.worker.version, 2)

  // Archive returns archived receipt + archived worker.
  const archiveRes = await handleFactoryWorkerArchive(store, scope, custom.id, { version: 1 }, 'req_w_delete')
  assert.equal(archiveRes.status, 200)
  const archived = (await archiveRes.json()) as { archived: boolean; workerId: string; worker: { archivedAt: string | null } }
  assert.equal(archived.archived, true)
  assert.equal(archived.workerId, custom.id)
  assert.ok(archived.worker.archivedAt)
})

test('workers HTTP handlers fail closed with canonical Stripe error envelopes on invariant violations, builtins, and conflicts', async () => {
  const scope = { ownerId: 'owner-w2', workspaceId: randomUUID() }
  const existingId = randomUUID()
  const store: WorkerProfileStore = {
    list: async () => [],
    get: async () => { throw new AgentProfileError('agentProfileNotFound', 404) },
    create: async () => { throw new AgentProfileError('agentProfileTooLarge', 413) },
    update: async () => { throw new AgentProfileError('agentProfileVersionConflict', 409) },
    archive: async () => { throw new AgentProfileError('agentProfileVersionConflict', 409) },
  }

  // Builtin workers are immutable: PATCH and DELETE return 409 RESOURCE_CONFLICT.
  const patchBuiltin = await handleFactoryWorkerUpdate(store, scope, 'reviewer', { name: 'Tampered' }, 'req_builtin_patch')
  assert.equal(patchBuiltin.status, 409)
  assert.equal(((await patchBuiltin.json()) as { error: { code: string } }).error.code, 'RESOURCE_CONFLICT')

  const deleteBuiltin = await handleFactoryWorkerArchive(store, scope, 'implementer', {}, 'req_builtin_del')
  assert.equal(deleteBuiltin.status, 409)
  assert.equal(((await deleteBuiltin.json()) as { error: { code: string } }).error.code, 'RESOURCE_CONFLICT')

  // Reviewer + persistent fails closed with 400 VALIDATION_ERROR before touching store.
  const badReviewer = await handleFactoryWorkersCreate(store, scope, {
    name: 'Broken Reviewer',
    capabilityRole: 'reviewer',
    conversationMode: 'persistent',
  }, 'req_bad_rev')
  assert.equal(badReviewer.status, 400)
  const badRevBody = await badReviewer.json() as { error: { code: string; param: string; requestId: string } }
  assert.equal(badRevBody.error.code, 'VALIDATION_ERROR')
  assert.equal(badRevBody.error.param, 'conversationMode')
  assert.equal(badRevBody.error.requestId, 'req_bad_rev')

  // eve_factory + device fails closed with 400 VALIDATION_ERROR before touching store.
  const badRoute = await handleFactoryWorkersCreate(store, scope, {
    name: 'Local Eve',
    routing: { harness: 'eve_factory', place: 'device', provider: 'openrouter' },
  }, 'req_bad_route')
  assert.equal(badRoute.status, 400)
  assert.equal(((await badRoute.json()) as { error: { code: string } }).error.code, 'VALIDATION_ERROR')

  // Store 404 / 409 / 413 map cleanly onto Stripe contracts.
  assert.equal((await handleFactoryWorkerGet(store, scope, existingId, 'req_404')).status, 404)
  assert.equal((await handleFactoryWorkerGet(store, scope, 'not-a-uuid', 'req_bad_id')).status, 404)
  assert.equal((await handleFactoryWorkersCreate(store, scope, { name: 'Huge' }, 'req_413')).status, 413)
  assert.equal((await handleFactoryWorkerUpdate(store, scope, existingId, { version: 2, name: 'Stale' }, 'req_409')).status, 409)
})

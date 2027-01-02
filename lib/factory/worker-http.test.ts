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
  workerWorkspaceId,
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

test('worker workspace selectors agree before the server checks membership', () => {
  const id = randomUUID()
  const select = (query: string, active?: string) => workerWorkspaceId({
    request: new Request('https://mikka.example/api/factory/workers?' + query, {
      headers: active ? { 'x-mikka-workspace-id': active } : {},
    }),
  })
  assert.equal(select('workspaceId=' + id, id.toUpperCase()), id)
  assert.equal(select('workspaceId=' + id), id)
  assert.equal(select('', id), undefined, 'the common guard reads the active header')
  for (const query of ['workspaceId=' + randomUUID(), 'workspaceId=', 'workspaceId=' + id + '&workspaceId=' + id]) {
    assert.throws(() => select(query, id), { code: 'workspaceAccessDenied' })
  }
})

test('worker mutations pass presentation marks separately from content and routing', async () => {
  const scope = { ownerId: 'owner', workspaceId: randomUUID() }
  const stored = makeStoredProfile()
  const seen: unknown[] = []
  const store: WorkerProfileStore = {
    list: async () => [stored],
    get: async () => stored,
    create: async (_scope, _input, _id, mark) => { seen.push(['create', mark]); return stored },
    update: async (_scope, _id, _version, _input, mark) => { seen.push(['update', mark]); return stored },
    archive: async () => { throw new Error('unused') },
  }
  const mark = { icon: 'lens', color: 'teal' }
  const name = stored.name
  assert.equal((await handleFactoryWorkersCreate(store, scope, { name, mark }, 'create')).status, 201)
  for (const invalid of [{ icon: 'skull' }, { color: 'red' }]) {
    assert.equal((await handleFactoryWorkersCreate(store, scope, { name, mark: invalid }, 'invalid')).status, 400)
  }
  assert.equal((await handleFactoryWorkerUpdate(store, scope, stored.id, { name, version: 1 }, 'keep')).status, 200)
  assert.equal((await handleFactoryWorkerUpdate(store, scope, stored.id, { name, version: 1, mark: { icon: null } }, 'clear')).status, 200)
  assert.deepEqual(seen, [['create', mark], ['update', undefined], ['update', { icon: null }]])
})

test('workers HTTP handlers unify builtins + custom AgentProfiles, scope-hash Idempotency-Key across tenants, and support bodyless DELETE', async () => {
  const scopeA = { ownerId: 'owner-a', workspaceId: randomUUID() }
  const scopeB = { ownerId: 'owner-b', workspaceId: randomUUID() }
  const custom = makeStoredProfile()
  const recordedRequestIds: Array<{ ownerId: string; requestId: string | undefined }> = []

  const store: WorkerProfileStore = {
    list: async () => [custom],
    get: async (_scope, id) => {
      if (id !== custom.id) throw new AgentProfileError('agentProfileNotFound', 404)
      return custom
    },
    create: async (scope, input, requestId) => {
      recordedRequestIds.push({ ownerId: scope.ownerId, requestId })
      const parsed = input as Record<string, unknown>
      assert.equal('capabilityRole' in parsed, false)
      assert.equal('routing' in parsed, false)
      return makeStoredProfile({
        id: requestId ?? randomUUID(),
        name: String(parsed.name),
        ...(parsed.conversationMode === 'persistent' ? { conversationMode: 'persistent' } : {}),
      })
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

  // List returns 4 builtins followed by workspace custom workers.
  const listRes = await handleFactoryWorkersList(store, scopeA, 'req_w_list')
  assert.equal(listRes.status, 200)
  const listBody = await listRes.json() as { workers: Array<{ id: string; kind: string }> }
  assert.equal(listBody.workers.length, 5)
  assert.deepEqual(
    listBody.workers.slice(0, 4).map(w => w.id),
    ['triager', 'planner', 'implementer', 'reviewer'],
  )
  assert.equal(listBody.workers[4].id, custom.id)
  assert.equal(listBody.workers[4].kind, 'custom')

  // Get works for both builtin IDs and custom UUIDs.
  const builtinGet = await handleFactoryWorkerGet(store, scopeA, 'implementer', 'req_w_get_b')
  assert.equal(builtinGet.status, 200)
  assert.equal(((await builtinGet.json()) as { worker: { conversationMode: string } }).worker.conversationMode, 'persistent')

  const customGet = await handleFactoryWorkerGet(store, scopeA, custom.id, 'req_w_get_c')
  assert.equal(customGet.status, 200)
  assert.equal(((await customGet.json()) as { worker: { id: string } }).worker.id, custom.id)

  // Legacy analyst/research AgentProfile rows project onto active 'spec' stage (never retired 'research').
  const legacyResearchProfile = makeStoredProfile({ roles: ['research'] })
  const legacyStore: WorkerProfileStore = { ...store, get: async () => legacyResearchProfile }
  const legacyGet = await handleFactoryWorkerGet(legacyStore, scopeA, legacyResearchProfile.id, 'req_w_get_legacy')
  assert.equal(legacyGet.status, 200)
  const legacyWorker = ((await legacyGet.json()) as { worker: { capabilityRole: string; stageIds: string[] } }).worker
  assert.equal(legacyWorker.capabilityRole, 'analyst')
  assert.deepEqual(legacyWorker.stageIds, ['spec'])

  // Same UUID passed by two tenants MUST derive distinct scope-bound PKs (never pass raw UUID through!).
  const sharedUuid = randomUUID()
  const tenantACreate1 = await handleFactoryWorkersCreate(store, scopeA, { name: 'Data Worker', requestId: sharedUuid }, 'req_w_a1', sharedUuid.toUpperCase())
  const tenantACreate2 = await handleFactoryWorkersCreate(store, scopeA, { name: 'Data Worker' }, 'req_w_a2', sharedUuid.toUpperCase())
  const tenantBCreate = await handleFactoryWorkersCreate(store, scopeB, { name: 'Data Worker' }, 'req_w_b1', sharedUuid)
  assert.equal(tenantACreate1.status, 201)
  assert.equal(tenantACreate2.status, 201)
  assert.equal(tenantBCreate.status, 201)
  assert.equal(recordedRequestIds[0].requestId, recordedRequestIds[1].requestId)
  assert.notEqual(recordedRequestIds[0].requestId, sharedUuid)
  assert.notEqual(recordedRequestIds[0].requestId, recordedRequestIds[2].requestId)
  assert.match(recordedRequestIds[0].requestId ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

  // Disagreeing header Idempotency-Key and body requestId returns 409 RESOURCE_CONFLICT.
  const mismatch = await handleFactoryWorkersCreate(store, scopeA, { name: 'Data Worker', requestId: randomUUID() }, 'req_w_mismatch', randomUUID())
  assert.equal(mismatch.status, 409)
  assert.equal(((await mismatch.json()) as { error: { code: string } }).error.code, 'RESOURCE_CONFLICT')

  // Update increments version cleanly.
  const updateRes = await handleFactoryWorkerUpdate(store, scopeA, custom.id, { version: 1, name: 'Updated Specialist' }, 'req_w_patch')
  assert.equal(updateRes.status, 200)
  const updated = (await updateRes.json()) as { worker: { name: string; version: number } }
  assert.equal(updated.worker.name, 'Updated Specialist')
  assert.equal(updated.worker.version, 2)

  // Archive supports both bodyless DELETE Request and explicit JSON { version }.
  const bodylessDelete = await handleFactoryWorkerArchive(
    store,
    scopeA,
    custom.id,
    new Request(`https://mikka.example/api/factory/workers/${custom.id}`, { method: 'DELETE' }),
    'req_w_delete_empty',
  )
  assert.equal(bodylessDelete.status, 200)
  assert.equal(((await bodylessDelete.json()) as { archived: boolean }).archived, true)

  const jsonDelete = await handleFactoryWorkerArchive(
    store,
    scopeA,
    custom.id,
    new Request(`https://mikka.example/api/factory/workers/${custom.id}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1 }),
    }),
    'req_w_delete_json',
  )
  assert.equal(jsonDelete.status, 200)
  const archived = (await jsonDelete.json()) as { archived: boolean; workerId: string; worker: { archivedAt: string | null } }
  assert.equal(archived.archived, true)
  assert.equal(archived.workerId, custom.id)
  assert.ok(archived.worker.archivedAt)

  // Malformed JSON body on DELETE returns 400 VALIDATION_ERROR.
  const malformedDelete = await handleFactoryWorkerArchive(
    store,
    scopeA,
    custom.id,
    new Request(`https://mikka.example/api/factory/workers/${custom.id}`, { method: 'DELETE', body: '{not-json' }),
    'req_w_delete_bad_json',
  )
  assert.equal(malformedDelete.status, 400)
  assert.equal(((await malformedDelete.json()) as { error: { code: string } }).error.code, 'VALIDATION_ERROR')

  const persistentRes = await handleFactoryWorkersCreate(store, scopeA, { name: 'Persistent Custom', conversationMode: 'persistent' }, 'req_persistent_custom')
  assert.equal(persistentRes.status, 201)
  assert.equal(((await persistentRes.json()) as { worker: { conversationMode: string } }).worker.conversationMode, 'persistent')
})

test('worker PATCH preserves omitted content and distinguishes explicit clears from a rename or mark change', async () => {
  const scope = { ownerId: 'owner', workspaceId: randomUUID() }
  const current = makeStoredProfile({ version: 7, enabled: false })
  let written: unknown
  let mark: unknown
  const store: WorkerProfileStore = {
    list: async () => assert.fail(),
    get: async (reader, id) => {
      assert.deepEqual(reader, scope)
      assert.equal(id, current.id)
      return current
    },
    create: async () => assert.fail(),
    update: async (reader, id, version, input, selected) => {
      assert.deepEqual(reader, scope)
      assert.equal(id, current.id)
      if (version !== current.version) throw new AgentProfileError('agentProfileVersionConflict', 409)
      written = input
      mark = selected
      return current
    },
    archive: async () => assert.fail(),
  }
  const patch = (body: unknown) => handleFactoryWorkerUpdate(store, scope, current.id, body, 'req_patch')
  const name = 'Renamed'
  const chosen = { icon: 'diamond', color: 'violet' }
  assert.equal((await patch({ name, mark: chosen })).status, 200)
  assert.deepEqual(written, { name, description: current.description, instructions: current.instructions, skills: current.skills, enabled: false })
  assert.deepEqual(mark, chosen)
  const cleared = { name, description: '', instructions: '', skills: [], enabled: true }
  assert.equal((await patch({ ...cleared, version: 7 })).status, 200)
  assert.deepEqual(written, cleared)
  assert.equal(mark, undefined)
  assert.equal((await patch({ name, version: 6 })).status, 409)
  assert.equal((await patch({ name, mark: { icon: 'unregistered' } })).status, 400)
})

test('workers HTTP handlers fail closed with canonical Stripe errors on unsupported custom overrides, builtins, and exact AgentProfileError statuses', async () => {
  const scope = { ownerId: 'owner-w2', workspaceId: randomUUID() }
  const existingId = randomUUID()
  const store: WorkerProfileStore = {
    list: async () => { throw new AgentProfileError('agentProfileForbidden', 403) },
    get: async (_, id) => {
      if (id === existingId) return makeStoredProfile({ id })
      throw new AgentProfileError('agentProfileNotFound', 404)
    },
    create: async () => { throw new AgentProfileError('agentProfileTooLarge', 413) },
    update: async () => { throw new AgentProfileError('agentProfileVersionConflict', 409) },
    archive: async () => { throw new AgentProfileError('agentProfileUpstream', 503) },
  }

  // Builtin workers are immutable: PATCH and DELETE return 409 RESOURCE_CONFLICT.
  const patchBuiltin = await handleFactoryWorkerUpdate(store, scope, 'reviewer', { name: 'Tampered' }, 'req_builtin_patch')
  assert.equal(patchBuiltin.status, 409)
  assert.equal(((await patchBuiltin.json()) as { error: { code: string } }).error.code, 'RESOURCE_CONFLICT')

  const deleteBuiltin = await handleFactoryWorkerArchive(store, scope, 'implementer', {}, 'req_builtin_del')
  assert.equal(deleteBuiltin.status, 409)
  assert.equal(((await deleteBuiltin.json()) as { error: { code: string } }).error.code, 'RESOURCE_CONFLICT')

  // Reviewer + persistent and unsupported custom overrides fail closed with 400 VALIDATION_ERROR & exact param.
  const badCases: Array<[Record<string, unknown>, string]> = [
    [{ name: 'Broken Reviewer', capabilityRole: 'reviewer', conversationMode: 'persistent' }, 'conversationMode'],
    [{ name: 'Custom Routing', routing: { harness: 'codex', place: 'cloud' } }, 'routing'],
    [{ name: 'Custom Role', capabilityRole: 'classifier' }, 'capabilityRole'],
    [{ name: 'Wrong Stage', capabilityRole: 'analyst', stageIds: ['implement'] }, 'stageIds'],
    [{ name: 'Wrong Reviewer Stage', capabilityRole: 'reviewer', stageIds: ['implement'] }, 'stageIds'],
    [{ name: 'Default Role Stage Mismatch', stageIds: ['review'] }, 'stageIds'],
    [{ name: 'Cloud Cursor', routing: { harness: 'cursor', place: 'cloud', model: 'sonnet', source: { kind: 'api_key', keyId: '33333333-3333-4333-8333-333333333333' } } }, 'routing'],
    [{ name: 'Local Eve', routing: { harness: 'eve_factory', place: 'device' } }, 'routing.harness'],
    [{ name: 'Hosted Eve', routing: { harness: 'eve_factory', place: 'cloud' } }, 'routing.harness'],
    [{ name: 'Provider', routing: { harness: 'codex', place: 'cloud', provider: 'openrouter' } }, 'routing.provider'],
  ]
  for (const [payload, expectedParam] of badCases) {
    const res = await handleFactoryWorkersCreate(store, scope, payload, 'req_bad_custom')
    assert.equal(res.status, 400)
    const body = await res.json() as { error: { code: string; param: string; requestId: string } }
    assert.equal(body.error.code, 'VALIDATION_ERROR')
    assert.equal(body.error.param, expectedParam)
    assert.equal(body.error.requestId, 'req_bad_custom')
  }

  // Creating a custom reviewer passes stage='review', and PATCH cannot flip an existing reviewer to persistent.
  const reviewerProfile = makeStoredProfile({ roles: ['reviewer'] })
  const createdStages: unknown[] = []
  const reviewerStore: WorkerProfileStore = {
    ...store,
    get: async () => reviewerProfile,
    create: async (_scope, _input, _requestId, _mark, _routing, stage) => {
      createdStages.push(stage)
      return reviewerProfile
    },
  }
  const createReviewer = await handleFactoryWorkersCreate(reviewerStore, scope, {
    name: 'Security Reviewer',
    capabilityRole: 'reviewer',
    stageIds: ['review'],
  }, 'req_reviewer_create')
  assert.equal(createReviewer.status, 201)
  assert.deepEqual(createdStages, ['review'])
  assert.equal(((await createReviewer.json()) as { worker: { capabilityRole: string; stageIds: string[]; conversationMode: string } }).worker.conversationMode, 'isolated')
  const flipPersistent = await handleFactoryWorkerUpdate(reviewerStore, scope, reviewerProfile.id, {
    name: 'Security Reviewer',
    conversationMode: 'persistent',
  }, 'req_reviewer_persistent')
  assert.equal(flipPersistent.status, 409)

  // Exact AgentProfileError statuses (403, 404, 409, 413, 503) are preserved via toMikkaErrorContract.
  assert.equal((await handleFactoryWorkersList(store, scope, 'req_403')).status, 403)
  assert.equal((await handleFactoryWorkerGet(store, scope, randomUUID(), 'req_404')).status, 404)
  assert.equal((await handleFactoryWorkerGet(store, scope, 'not-a-uuid', 'req_bad_id')).status, 404)
  assert.equal((await handleFactoryWorkersCreate(store, scope, { name: 'Huge' }, 'req_413')).status, 413)
  assert.equal((await handleFactoryWorkerUpdate(store, scope, existingId, { version: 2, name: 'Stale' }, 'req_409')).status, 409)
  assert.equal((await handleFactoryWorkerArchive(store, scope, existingId, { version: 1 }, 'req_503')).status, 503)
})

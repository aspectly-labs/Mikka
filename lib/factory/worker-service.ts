import 'server-only'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { AgentProfileError, profileWorkerRole, type AgentProfile, type AgentProfileScope } from './agent-profile-definition'
import { validateProfileScope, type AgentProfileStore } from './agent-profile-store'
import {
  BUILTIN_FACTORY_WORKERS,
  DEFAULT_WORKER_ROUTING,
  factoryWorkerSchema,
  workerArchiveInputSchema,
  workerCreateInputSchema,
  workerUpdateInputSchema,
  WORKER_STAGE,
  type FactoryWorker,
  type WorkerCreateInput,
  type WorkerUpdateInput,
} from './worker-contract'

export type WorkerProfileStore = Pick<AgentProfileStore, 'list' | 'get' | 'create' | 'update' | 'archive'> & Partial<Pick<AgentProfileStore, 'routes' | 'setStageRoute'>>

function configured(worker: FactoryWorker, settings?: import('./worker-route').WorkerPreference): FactoryWorker {
  const version=worker.kind==='builtin' && worker.id!=='triager' ? (settings?.version ?? 1) : worker.version
  return {...worker,...(version?{version}:{}),routing:settings?.routing??DEFAULT_WORKER_ROUTING}
}

const BUILTIN_BY_ID = new Map(BUILTIN_FACTORY_WORKERS.map(worker => [worker.id, worker]))

/** Project a persisted content-only `AgentProfile` row into the unified `FactoryWorker` contract. */
function agentProfileToWorker(profile: AgentProfile): FactoryWorker {
  const capabilityRole = profileWorkerRole(profile)
  return factoryWorkerSchema.parse({
    id: profile.id,
    name: profile.name,
    description: profile.description,
    kind: 'custom',
    capabilityRole,
    stageIds: [WORKER_STAGE[capabilityRole]],
    conversationMode: profile.conversationMode ?? 'isolated',
    routing: DEFAULT_WORKER_ROUTING,
    instructions: profile.instructions,
    skills: profile.skills,
    enabled: profile.enabled,
    version: profile.version,
    digest: profile.digest,
    icon: profile.icon,
    color: profile.color,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    archivedAt: profile.archivedAt,
  })
}

/** Convert validated worker input into a content-only `AgentProfileStore` payload. */
function toAgentProfileInput(input: Pick<WorkerCreateInput, 'name' | 'description' | 'instructions' | 'skills' | 'enabled' | 'conversationMode'>) {
  return {
    name: input.name,
    description: input.description,
    instructions: input.instructions,
    skills: input.skills,
    enabled: input.enabled,
    ...(input.conversationMode === 'persistent' ? { conversationMode: input.conversationMode } : {}),
  }
}

/** Always hash `(ownerId, workspaceId, key)` into a scope-bound v5 UUID to prevent cross-tenant PK collisions. */
function deriveScopedRequestId(scope: AgentProfileScope, key: string): string {
  const bytes = createHash('sha256')
    .update(JSON.stringify(['factory-worker-create', scope.ownerId, scope.workspaceId, key.trim()]))
    .digest()
    .subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function assertMutableWorkerId(workerId: string): string {
  if (BUILTIN_BY_ID.has(workerId)) throw new AgentProfileError('workerBuiltinImmutable', 409)
  const parsed = z.uuid().safeParse(workerId)
  if (!parsed.success) throw new AgentProfileError('agentProfileNotFound', 404)
  return parsed.data
}

/** List built-in stage workers followed by active workspace custom workers. */
export async function listWorkspaceWorkers(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
): Promise<FactoryWorker[]> {
  validateProfileScope(scope)
  const profiles = await store.list(scope)
  const settings = await store.routes?.(scope)
  return [...BUILTIN_FACTORY_WORKERS, ...profiles.map(agentProfileToWorker)].map(worker=>configured(worker,settings?.get(worker.id)))
}

/** Read a single built-in or workspace custom worker. */
export async function getWorkspaceWorker(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
  workerId: string,
): Promise<FactoryWorker> {
  validateProfileScope(scope)
  const builtin = BUILTIN_BY_ID.get(workerId)
  if (builtin) return configured(builtin,(await store.routes?.(scope,workerId))?.get(workerId))
  const parsedId = z.uuid().safeParse(workerId)
  if (!parsedId.success) throw new AgentProfileError('agentProfileNotFound', 404)
  return configured(agentProfileToWorker(await store.get(scope, parsedId.data)),(await store.routes?.(scope,workerId))?.get(workerId))
}

/** Create a custom workspace worker backed by `AgentProfileStore` (preserving content-only storage). */
export async function createWorkspaceWorker(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
  rawInput: unknown,
  options?: { idempotencyKey?: string },
): Promise<FactoryWorker> {
  validateProfileScope(scope)
  const input: WorkerCreateInput = workerCreateInputSchema.parse(rawInput)
  const bodyKey = input.requestId?.trim()
  const headerKey = options?.idempotencyKey?.trim()
  if (bodyKey && headerKey && bodyKey.toLowerCase() !== headerKey.toLowerCase()) {
    throw new AgentProfileError('agentProfileRequestConflict', 409)
  }
  const effectiveKey = bodyKey?.toLowerCase() ?? (z.uuid().safeParse(headerKey).success ? headerKey?.toLowerCase() : headerKey)
  const requestId = effectiveKey ? deriveScopedRequestId(scope, effectiveKey) : undefined
  const stage = input.capabilityRole === 'analyst' ? 'spec'
    : input.capabilityRole === 'reviewer' ? 'review' : 'execute'
  const created = await store.create(scope, toAgentProfileInput(input), requestId, input.mark, input.routing, stage)
  return {...agentProfileToWorker(created), routing:input.routing}
}

/** A built-in stage exposes only execution settings. Its role and instructions stay with the Blueprint. */
export async function updateWorkspaceWorker(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
  workerId: string,
  rawInput: unknown,
): Promise<FactoryWorker> {
  validateProfileScope(scope)
  const input: WorkerUpdateInput = workerUpdateInputSchema.parse(rawInput)
  if (!('name' in input)) {
    const worker=BUILTIN_BY_ID.get(workerId)
    if (!worker || worker.capabilityRole==='classifier' || !store.setStageRoute) throw new AgentProfileError('workerBuiltinImmutable',409)
    return configured(worker,await store.setStageRoute(scope,workerId,input.version,input.routing))
  }
  const id = assertMutableWorkerId(workerId)
  const current = await store.get(scope, id)
  const role = profileWorkerRole(current)
  if ((input.capabilityRole && input.capabilityRole !== role) || (input.stageIds.length && input.stageIds[0] !== WORKER_STAGE[role])) {
    throw new AgentProfileError('agentProfilePinConflict')
  }
  const nextMode = input.conversationMode ?? current.conversationMode
  if (role === 'reviewer' && nextMode === 'persistent') {
    throw new AgentProfileError('agentProfilePinConflict')
  }
  const updated = await store.update(scope, id, input.version ?? current.version, {
    name: input.name,
    description: input.description ?? current.description,
    instructions: input.instructions ?? current.instructions,
    skills: input.skills ?? current.skills,
    enabled: input.enabled ?? current.enabled,
    ...(nextMode === 'persistent' ? { conversationMode: nextMode } : {}),
  }, input.mark,input.routing)
  const routing=input.routing??(await store.routes?.(scope,id))?.get(id)?.routing??DEFAULT_WORKER_ROUTING
  return {...agentProfileToWorker(updated),routing}
}

/** Archive a custom workspace worker; built-in workers cannot be archived. */
export async function archiveWorkspaceWorker(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
  workerId: string,
  rawInput: unknown = {},
): Promise<FactoryWorker> {
  validateProfileScope(scope)
  const id = assertMutableWorkerId(workerId)
  const input = workerArchiveInputSchema.parse(rawInput)
  const version = input.version ?? (await store.get(scope, id)).version
  const archived = await store.archive(scope, id, version)
  return agentProfileToWorker(archived)
}

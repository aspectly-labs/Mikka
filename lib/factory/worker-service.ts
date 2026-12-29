import 'server-only'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { AgentProfileError, type AgentProfile, type AgentProfileScope } from './agent-profile-definition'
import { validateProfileScope, type AgentProfileStore } from './agent-profile-store'
import {
  BUILTIN_FACTORY_WORKERS,
  factoryWorkerSchema,
  workerArchiveInputSchema,
  workerCreateInputSchema,
  workerUpdateInputSchema,
  type FactoryWorker,
  type WorkerCapabilityRole,
  type WorkerCreateInput,
  type WorkerUpdateInput,
} from './worker-contract'

export type WorkerProfileStore = Pick<AgentProfileStore, 'list' | 'get' | 'create' | 'update' | 'archive'>

const BUILTIN_BY_ID = new Map(BUILTIN_FACTORY_WORKERS.map(worker => [worker.id, worker]))

const ROLE_DEFAULT_STAGES: Record<WorkerCapabilityRole, readonly string[]> = {
  classifier: ['triage'],
  analyst: ['spec'],
  implementer: ['implement'],
  reviewer: ['review'],
}

function inferCapabilityRole(roles: readonly string[]): WorkerCapabilityRole {
  const lowered = new Set(roles.map(role => role.trim().toLowerCase()))
  if (lowered.has('reviewer') || lowered.has('review')) return 'reviewer'
  if (lowered.has('analyst') || lowered.has('planner') || lowered.has('spec') || lowered.has('research')) return 'analyst'
  if (lowered.has('classifier') || lowered.has('triage') || lowered.has('triager')) return 'classifier'
  return 'implementer'
}

/** Project a persisted content-only `AgentProfile` row into the unified `FactoryWorker` contract. */
function agentProfileToWorker(profile: AgentProfile): FactoryWorker {
  const capabilityRole = inferCapabilityRole(profile.roles)
  return factoryWorkerSchema.parse({
    id: profile.id,
    name: profile.name,
    description: profile.description,
    kind: 'custom',
    capabilityRole,
    stageIds: [...ROLE_DEFAULT_STAGES[capabilityRole]],
    conversationMode: 'isolated',
    routing: {
      harness: profile.harness === 'auto' ? 'inherit' : profile.harness,
      place: 'inherit',
      provider: null,
      model: profile.model.mode === 'fixed' ? profile.model.model : null,
      effort: profile.effort ?? null,
    },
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
function toAgentProfileInput(input: Pick<WorkerCreateInput, 'name' | 'description' | 'instructions' | 'skills' | 'enabled'>) {
  return {
    name: input.name,
    description: input.description,
    instructions: input.instructions,
    skills: input.skills,
    enabled: input.enabled,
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
  return [...BUILTIN_FACTORY_WORKERS, ...profiles.map(agentProfileToWorker)]
}

/** Read a single built-in or workspace custom worker. */
export async function getWorkspaceWorker(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
  workerId: string,
): Promise<FactoryWorker> {
  validateProfileScope(scope)
  const builtin = BUILTIN_BY_ID.get(workerId)
  if (builtin) return builtin
  const parsedId = z.uuid().safeParse(workerId)
  if (!parsedId.success) throw new AgentProfileError('agentProfileNotFound', 404)
  return agentProfileToWorker(await store.get(scope, parsedId.data))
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
  const created = await store.create(scope, toAgentProfileInput(input), requestId, input.mark)
  return agentProfileToWorker(created)
}

/** Update an existing custom workspace worker; built-in workers are immutable. */
export async function updateWorkspaceWorker(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
  workerId: string,
  rawInput: unknown,
): Promise<FactoryWorker> {
  validateProfileScope(scope)
  const id = assertMutableWorkerId(workerId)
  const input: WorkerUpdateInput = workerUpdateInputSchema.parse(rawInput)
  const current = await store.get(scope, id)
  const updated = await store.update(scope, id, input.version ?? current.version, {
    name: input.name,
    description: input.description ?? current.description,
    instructions: input.instructions ?? current.instructions,
    skills: input.skills ?? current.skills,
    enabled: input.enabled ?? current.enabled,
  }, input.mark)
  return agentProfileToWorker(updated)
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

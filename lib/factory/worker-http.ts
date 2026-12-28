import { z } from 'zod'
import { routeError, routeJson } from '@/lib/primitives/define-route'
import type { MikkaErrorContract } from '@/lib/primitives/error-contract'
import { AgentProfileError, type AgentProfileScope } from './agent-profile-definition'
import { FactoryError } from './contract'
import {
  archiveWorkspaceWorker,
  createWorkspaceWorker,
  getWorkspaceWorker,
  listWorkspaceWorkers,
  updateWorkspaceWorker,
  type WorkerProfileStore,
} from './worker-service'

const NOT_FOUND_CONTRACT: MikkaErrorContract = {
  code: 'RESOURCE_NOT_FOUND',
  category: 'validation',
  httpStatus: 404,
  retryable: false,
  primaryAction: { kind: 'none' },
}

const CONFLICT_CONTRACT: MikkaErrorContract = {
  code: 'RESOURCE_CONFLICT',
  category: 'validation',
  httpStatus: 409,
  retryable: false,
  primaryAction: { kind: 'none' },
}

const VALIDATION_CONTRACT: MikkaErrorContract = {
  code: 'VALIDATION_ERROR',
  category: 'validation',
  httpStatus: 400,
  retryable: false,
  primaryAction: { kind: 'none' },
}

const TOO_LARGE_CONTRACT: MikkaErrorContract = {
  code: 'MESSAGE_TOO_LONG',
  category: 'validation',
  httpStatus: 413,
  retryable: false,
  primaryAction: { kind: 'none' },
}

function workerErrorResponse(error: unknown, requestId: string): Response {
  if (error instanceof AgentProfileError) {
    if (error.status === 404 || error.code === 'agentProfileNotFound' || error.code === 'agentProfileScopeNotFound') {
      return routeError(NOT_FOUND_CONTRACT, { requestId, param: 'workerId' })
    }
    if (error.status === 413 || error.code === 'agentProfileTooLarge') {
      return routeError(TOO_LARGE_CONTRACT, { requestId, param: 'body' })
    }
    if (error.status === 400 || error.code === 'agentProfileLimit' || error.code === 'agentProfileSkillUnavailable') {
      return routeError(VALIDATION_CONTRACT, { requestId, param: 'body' })
    }
    return routeError(CONFLICT_CONTRACT, { requestId, param: 'workerId' })
  }
  if (error instanceof FactoryError && error.code === 'factoryRouteUnavailable') {
    return routeError(VALIDATION_CONTRACT, { requestId, param: 'routing' })
  }
  if (error instanceof z.ZodError) {
    const param = error.issues[0]?.path?.map(String).join('.') || 'body'
    return routeError(VALIDATION_CONTRACT, { requestId, param })
  }
  throw error
}

export async function handleFactoryWorkersList(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
  requestId: string,
): Promise<Response> {
  try {
    return routeJson({ workers: await listWorkspaceWorkers(store, scope) }, 200)
  } catch (error) {
    return workerErrorResponse(error, requestId)
  }
}

export async function handleFactoryWorkersCreate(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
  body: unknown,
  requestId: string,
  idempotencyKey?: string,
): Promise<Response> {
  try {
    const worker = await createWorkspaceWorker(store, scope, body, { idempotencyKey })
    return routeJson({ worker }, 201)
  } catch (error) {
    return workerErrorResponse(error, requestId)
  }
}

export async function handleFactoryWorkerGet(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
  workerId: string,
  requestId: string,
): Promise<Response> {
  try {
    return routeJson({ worker: await getWorkspaceWorker(store, scope, workerId) }, 200)
  } catch (error) {
    return workerErrorResponse(error, requestId)
  }
}

export async function handleFactoryWorkerUpdate(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
  workerId: string,
  body: unknown,
  requestId: string,
): Promise<Response> {
  try {
    const worker = await updateWorkspaceWorker(store, scope, workerId, body)
    return routeJson({ worker }, 200)
  } catch (error) {
    return workerErrorResponse(error, requestId)
  }
}

export async function handleFactoryWorkerArchive(
  store: WorkerProfileStore,
  scope: AgentProfileScope,
  workerId: string,
  body: unknown,
  requestId: string,
): Promise<Response> {
  try {
    const worker = await archiveWorkspaceWorker(store, scope, workerId, body)
    return routeJson({ archived: true, workerId: worker.id, worker }, 200)
  } catch (error) {
    return workerErrorResponse(error, requestId)
  }
}

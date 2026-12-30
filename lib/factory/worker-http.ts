import { z } from 'zod'
import { WorkspaceError } from '@/lib/workspace-error'
import { workspaceIdQuery, workspaceSelection } from '@/lib/workspace-selection'
import { routeError, routeJson } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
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

// The URL can select a workspace only when it agrees with any active selection.
export function workerWorkspaceId({ request }: { request: Request }) {
  const workspaceId = workspaceIdQuery({ request })
  const selected = workspaceSelection(request.headers)
  if (workspaceId === null || (selected.present && workspaceId && selected.workspaceId !== workspaceId)) {
    throw new WorkspaceError('workspaceAccessDenied')
  }
  return workspaceId
}

function workerErrorResponse(error: unknown, requestId: string): Response {
  if (error instanceof AgentProfileError) {
    const param = error.status === 404 || error.status === 409 ? 'workerId' : 'body'
    return routeError(toMikkaErrorContract(error, { status: error.status }), { requestId, param })
  }
  if (error instanceof FactoryError && error.code === 'factoryRouteUnavailable') {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'routing' })
  }
  if (error instanceof z.ZodError) {
    const param = error.issues[0]?.path?.map(String).join('.') || 'body'
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param })
  }
  if (error instanceof SyntaxError) {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'body' })
  }
  throw error
}

async function readOptionalJsonBody(source: Request | unknown): Promise<unknown> {
  if (!(source instanceof Request)) return source ?? {}
  const text = await source.text()
  return text.trim().length === 0 ? {} : JSON.parse(text)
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
  bodyOrRequest: Request | unknown,
  requestId: string,
): Promise<Response> {
  try {
    const body = await readOptionalJsonBody(bodyOrRequest)
    const worker = await archiveWorkspaceWorker(store, scope, workerId, body)
    return routeJson({ archived: true, workerId: worker.id, worker }, 200)
  } catch (error) {
    return workerErrorResponse(error, requestId)
  }
}

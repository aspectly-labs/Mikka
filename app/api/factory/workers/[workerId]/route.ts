import { pool } from '@/lib/db'
import { AgentProfileStore } from '@/lib/factory/agent-profile-store'
import {
  workerArchiveInputSchema,
  workerUpdateInputSchema,
  type WorkerArchiveInput,
  type WorkerUpdateInput,
} from '@/lib/factory/worker-contract'
import {
  handleFactoryWorkerArchive,
  handleFactoryWorkerGet,
  handleFactoryWorkerUpdate,
} from '@/lib/factory/worker-http'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'

const workerStore = new AgentProfileStore(pool)

const queryWorkspaceId = ({ request }: { request: Request }) =>
  new URL(request.url).searchParams.get('workspaceId')

export const GET = defineRoute<'session', 'member', { workerId: string }>(
  {
    route: '/api/factory/workers/[workerId]',
    auth: 'session',
    origin: 'any',
    workspace: 'member',
    freshSession: true,
    workspaceId: queryWorkspaceId,
  },
  ({ user, workspace, params, requestId }) =>
    handleFactoryWorkerGet(workerStore, { ownerId: user.id, workspaceId: workspace.id }, params.workerId, requestId),
)

export const PATCH = defineRoute<'session', 'member', { workerId: string }, unknown, WorkerUpdateInput, 'optional'>(
  {
    route: '/api/factory/workers/[workerId]',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'member',
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: workerUpdateInputSchema,
    workspaceId: queryWorkspaceId,
  },
  ({ user, workspace, params, body, requestId }) =>
    handleFactoryWorkerUpdate(workerStore, { ownerId: user.id, workspaceId: workspace.id }, params.workerId, body, requestId),
)

export const DELETE = defineRoute<'session', 'member', { workerId: string }, unknown, WorkerArchiveInput, 'optional'>(
  {
    route: '/api/factory/workers/[workerId]',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'member',
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: workerArchiveInputSchema,
    workspaceId: queryWorkspaceId,
  },
  ({ user, workspace, params, body, requestId }) =>
    handleFactoryWorkerArchive(workerStore, { ownerId: user.id, workspaceId: workspace.id }, params.workerId, body, requestId),
)

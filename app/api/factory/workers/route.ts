import { pool } from '@/lib/db'
import { AgentProfileStore } from '@/lib/factory/agent-profile-store'
import {
  workerCreateInputSchema,
  type WorkerCreateInput,
} from '@/lib/factory/worker-contract'
import {
  handleFactoryWorkersCreate,
  handleFactoryWorkersList,
} from '@/lib/factory/worker-http'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'

const workerStore = new AgentProfileStore(pool)

const queryWorkspaceId = ({ request }: { request: Request }) =>
  new URL(request.url).searchParams.get('workspaceId')

export const GET = defineRoute(
  {
    route: '/api/factory/workers',
    auth: 'session',
    origin: 'any',
    workspace: 'member',
    freshSession: true,
    workspaceId: queryWorkspaceId,
  },
  ({ user, workspace, requestId }) =>
    handleFactoryWorkersList(workerStore, { ownerId: user.id, workspaceId: workspace.id }, requestId),
)

export const POST = defineRoute<'session', 'member', Record<string, string>, unknown, WorkerCreateInput, 'optional'>(
  {
    route: '/api/factory/workers',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'member',
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: workerCreateInputSchema,
    workspaceId: queryWorkspaceId,
  },
  ({ user, workspace, body, requestId, idempotencyKey }) =>
    handleFactoryWorkersCreate(workerStore, { ownerId: user.id, workspaceId: workspace.id }, body, requestId, idempotencyKey),
)

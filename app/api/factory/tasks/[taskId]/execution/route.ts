import { readFactoryExecutionView } from '@/lib/factory/attempt-history'
import { serveFactoryTaskView } from '@/lib/factory/task-view-route'
import { defineRoute } from '@/lib/primitives/define-route'

/** GET /api/factory/tasks/[taskId]/execution — #3087 canonical stage-execution
 * envelope: one projection over the existing FactoryTask/attempt/run/device/
 * candidate/machine state; no second state machine or table. */

export const GET = defineRoute<'session', 'none', { taskId: string }>(
  {
    route: '/api/factory/tasks/[taskId]/execution',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  ({ params, session }) => serveFactoryTaskView(readFactoryExecutionView, params.taskId, session),
)

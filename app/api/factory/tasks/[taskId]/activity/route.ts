import { readFactoryActivity } from '@/lib/factory/activity'
import { serveFactoryTaskView } from '@/lib/factory/task-view-route'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'session', 'none', { taskId: string }>(
  {
    route: '/api/factory/tasks/[taskId]/activity',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  ({ params, session }) => serveFactoryTaskView(readFactoryActivity, params.taskId, session),
)

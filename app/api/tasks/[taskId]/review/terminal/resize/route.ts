import { reviewTerminal } from '@/lib/coding-workspace/terminal/http'
import { defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute<'public','none',{ taskId: string }>(
  {
    route: '/api/tasks/[taskId]/review/terminal/resize',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  ({ request, params }) => reviewTerminal.resize(request, params.taskId),
)

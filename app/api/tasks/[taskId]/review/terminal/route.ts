import { reviewTerminal } from '@/lib/coding-workspace/terminal/http'
import { defineRoute } from '@/lib/primitives/define-route'

export const maxDuration = 300

const spec = {
  route: '/api/tasks/[taskId]/review/terminal',
  auth: 'public',
  origin: 'any',
  workspace: 'none',
} as const

export const GET = defineRoute<'public','none',{ taskId: string }>(
  spec,
  ({ request, params }) => reviewTerminal.stream(request, params.taskId),
)

export const DELETE = defineRoute<'public','none',{ taskId: string }>(
  spec,
  ({ request, params }) => reviewTerminal.close(request, params.taskId),
)

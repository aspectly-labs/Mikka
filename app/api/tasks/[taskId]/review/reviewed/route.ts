import { taskReviewHttp } from '@/lib/coding-workspace/task-review/http'
import { markTaskReviewFiles } from '@/lib/coding-workspace/task-review/reviewed'
import { readNativeTaskReviewedFiles } from '@/lib/coding-workspace/task-review/native-reviewed'
import { defineRoute } from '@/lib/primitives/define-route'

const handler = taskReviewHttp(markTaskReviewFiles)
const read = taskReviewHttp(readNativeTaskReviewedFiles)

export const GET = defineRoute<'public','none',{ taskId: string }>(
  { route: '/api/tasks/[taskId]/review/reviewed', auth: 'public', origin: 'any', workspace: 'none' },
  ({ request, params }) => read(request, { params: Promise.resolve(params) }),
)

export const POST = defineRoute<'public','none',{ taskId: string }>(
  { route: '/api/tasks/[taskId]/review/reviewed', auth: 'public', origin: 'any', workspace: 'none' },
  ({ request, params }) => handler(request, { params: Promise.resolve(params) }),
)

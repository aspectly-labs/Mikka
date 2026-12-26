import { taskReviewHttp } from '@/lib/coding-workspace/task-review/http'
import { markTaskReviewFiles } from '@/lib/coding-workspace/task-review/reviewed'
import { readNativeTaskReviewedFiles } from '@/lib/coding-workspace/task-review/native-reviewed'
import { defineRoute } from '@/lib/primitives/define-route'

const read = taskReviewHttp(readNativeTaskReviewedFiles)

export const GET = defineRoute<'public','none',{ taskId: string }>(
  { route: '/api/tasks/[taskId]/review/reviewed', auth: 'public', origin: 'any', workspace: 'none' },
  read,
)

export const POST = defineRoute<'public','none',{ taskId: string }>(
  { route: '/api/tasks/[taskId]/review/reviewed', auth: 'public', origin: 'any', workspace: 'none' },
  taskReviewHttp(markTaskReviewFiles),
)

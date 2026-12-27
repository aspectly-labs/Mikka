import { cloudComputerTasksEnabled } from '@/lib/cloud-computer-flag'
import { getApiSession } from '@/lib/api-auth'
import { pool } from '@/lib/db'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { ComputerStore } from './store'
import { createComputerHandler } from './handler'
import { ensureCloudBotWorker } from './wake-worker'

export const computerRoute = createComputerHandler(new ComputerStore(pool), async request => {
  const session = await getApiSession({ headers: request.headers })
  if (!session?.user) return null
  const context = await loadWorkspaceContext(undefined, session.user)
  return { userId: session.user.id, workspaceId: context.workspace.id }
}, async (actor, botId) => {
  if (!cloudComputerTasksEnabled()) return
  await ensureCloudBotWorker(pool, actor, botId)
})

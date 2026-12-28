import { cloudComputerTasksEnabled } from '@/lib/cloud-computer-flag'
import { pool } from '@/lib/db'
import { ComputerStore } from './store'
import { createComputerHandler } from './handler'
import { ensureCloudBotWorker } from './wake-worker'

export { computerUnavailable } from './handler'

export const computerRoute = createComputerHandler(new ComputerStore(pool), async (actor, botId) => {
  if (!cloudComputerTasksEnabled()) return
  await ensureCloudBotWorker(pool, actor, botId)
})

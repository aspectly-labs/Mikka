import { cronJob } from '@/lib/background'
import { defineRoute } from '@/lib/primitives/define-route'
import { sweepAccountDeletions } from '@/lib/account/deletion-jobs'
import { cleanupChatFiles } from '@/lib/chat-attachments/store'
import { sweepWorkspaceDeletions } from '@/lib/workspace-admin/general'
export const maxDuration = 60
const headers = { 'cache-control': 'no-store' }
const handleGET = defineRoute(
  { auth: 'cron-secret', origin: 'any', workspace: 'none' },
  async () => {
    try { const result = await sweepAccountDeletions(); const workspace = await sweepWorkspaceDeletions(); const attachments = await cleanupChatFiles(); return Response.json({ ...result, workspace, attachments }, { headers }) }
    catch { return Response.json({ error: 'accountDeletionUnavailable' }, { status: 503, headers }) }
  },
)

export const GET = cronJob('account-deletions', handleGET)

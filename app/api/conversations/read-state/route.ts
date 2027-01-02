import { z } from 'zod'
import { effectiveRequestWorkspace } from '@/lib/request-workspace'
import { changeThreadRead, threadReadReceipts, type ThreadReadChange } from '@/lib/thread-reads'
import { defineRoute, routeJson as json } from '@/lib/primitives/define-route'
import { readJsonBodyResult } from '@/lib/primitives/http-body'

const change = z.union([
  z.strictObject({ action: z.literal('unread'), runId: z.uuid() }),
  z.strictObject({ action: z.literal('unread'), chatId: z.uuid() }),
  z.strictObject({ action: z.literal('read'), chatId: z.uuid() }),
  // 标为已读 from a list row: up to the run's activity right now, read here rather than sent by the client.
  z.strictObject({ action: z.literal('readLatest'), runId: z.uuid() }),
  z.object({ action: z.literal('read'), runId: z.uuid(), through: z.iso.datetime().nullable(), revision: z.number().int().nonnegative() }),
  z.object({ action: z.literal('readAll') }),
])

export const POST = defineRoute<'session', 'pat-scoped'>(
  { auth: 'session', origin: 'native-mobile-allowed', workspace: 'pat-scoped' },
  async ({ request, user }) => {
    const rawBody = await readJsonBodyResult(request)
    const parsed = change.safeParse(rawBody.ok ? rawBody.value : null)
    if (!parsed.success) return json({ error: 'invalidInput' }, 422)
    const workspaceId = await effectiveRequestWorkspace(user)
    if (!workspaceId) return json({ error: 'conversationNotFound' }, 404)
    let read: ThreadReadChange
    if (parsed.data.action === 'readLatest') {
      const [receipt] = await threadReadReceipts(user.id, [parsed.data.runId])
      if (!receipt) return json({ error: 'conversationNotFound' }, 404)
      read = { action: 'read', runId: receipt.id, through: receipt.through, revision: receipt.revision }
    } else read = parsed.data
    if (!await changeThreadRead(user, workspaceId, read)) return json({ error: 'conversationNotFound' }, 404)
    return json({ ok: true })
  },
)

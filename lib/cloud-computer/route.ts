import 'server-only'
import { RouteResponse } from '@/lib/server-runtime/server'
import { afterJob } from '@/lib/background'
import { z } from 'zod'
import { start } from 'workflow/api'
import { workspaceSessionStillValid } from '@/lib/http-security'
import type { RouteContext } from '@/lib/primitives/define-route'
import { pool } from '@/lib/db'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { ComputerError } from '@/lib/computer/store'
import { factoryEventId } from '@/lib/factory/event-id'
import { buildWebSubagentExecutionEnvelope } from '@/lib/factory/execution-envelope'
import { startSubagentSchema } from '@mikka/protocol/subagent'
import { SubagentStore } from './subagents'
import { webSubagentWorkflow } from '@/workflows/subagent/workflow'
const headers = { 'Cache-Control': 'private, no-store' }
type SubagentRequest = RouteContext<'session', 'member', { botId: string; id: string }, unknown, undefined, 'optional' | undefined>
  | RouteContext<'session', 'pat-scoped', { botId: string }, unknown, undefined, 'optional'>

export function browserUnavailable(error: unknown, lookup?: 'session' | 'workspace') {
  if (lookup === 'session') throw error
  return RouteResponse.json({ error: 'Browser runtime unavailable' }, { status: 503, headers })
}

export async function subagentRoute(context: SubagentRequest, action?: 'viewer' | 'stop') {
  const { request, session, params: { botId } } = context
  const response = (body: unknown, status = 200) => RouteResponse.json(body, { status, headers })
  try {
    if (request.method !== 'GET' && request.headers.get('origin') !== new URL(request.url).origin) return response({ error: 'Invalid origin' }, 403)
    z.uuid().parse(botId)
    const store = new SubagentStore(pool)
    if (!context.workspace) {
      const { task } = startSubagentSchema.parse(await request.json())
      const { idempotencyKey, requestedWorkspaceId } = context
      if (!await workspaceSessionStillValid(request, session)) return response({ error: 'authRequired' }, 401)
      const { workspace } = await loadWorkspaceContext(requestedWorkspaceId ?? undefined, session.user)
      const actor = { userId: session.user.id, workspaceId: workspace.id }
      const deterministicId = idempotencyKey
        ? factoryEventId('web-subagent', `${actor.userId}:${actor.workspaceId}:${botId}:${idempotencyKey}`)
        : undefined
      const { row, created } = await store.createWithReceipt(actor, botId, task, deterministicId)
      const execution = buildWebSubagentExecutionEnvelope(row.status)
      if (created) {
        afterJob('after:subagent-start', () => start(webSubagentWorkflow, [actor, botId, row.id]).then(() => undefined))
      }
      return response({ subagentId: row.id, state: row.status, workStatus: execution.workStatus, execution }, 202)
    }
    const id = z.uuid().parse(context.params.id)
    const actor = { userId: session.user.id, workspaceId: context.workspace.id }
    if (action === 'viewer') return response(await store.viewer(actor, botId, id))
    if (action === 'stop') {
      const row = await store.stop(actor, botId, id)
      const execution = buildWebSubagentExecutionEnvelope(row.status)
      return response({ subagentId: row.id, state: row.status, workStatus: execution.workStatus, execution })
    }
    const row = await store.get(actor, botId, id)
    const execution = buildWebSubagentExecutionEnvelope(row.status)
    const approval = (await pool.query(`SELECT id,input->>'summary' AS summary,created_at FROM (SELECT id,input,"createdAt" AS created_at FROM pending_actions WHERE "userId"=$2 AND action='browser_operation' AND status='pending' AND input->>'subagentId'=$1 AND "createdAt">now()-interval '5 minutes') p ORDER BY created_at DESC LIMIT 1`, [id, actor.userId])).rows[0] ?? null
    return response({ subagentId: row.id, botId: row.botId, task: row.task, state: row.status, workStatus: execution.workStatus, execution, step: row.step, needs: row.needs, approval })
  } catch (error) {
    if (error instanceof ComputerError) return response({ error: error.message }, error.status)
    if (error instanceof z.ZodError || error instanceof SyntaxError) return response({ error: 'Invalid request' }, 400)
    return browserUnavailable(error)
  }
}

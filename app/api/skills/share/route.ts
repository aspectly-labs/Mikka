import type { z } from 'zod'
import type { ApiSession } from '@/lib/api-auth'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse } from '@/lib/plugins/http'
import { shareSkillSchema, WorkspaceSkillStore } from '@/lib/plugins/workspace-skill'
import { defineRoute } from '@/lib/primitives/define-route'

type ShareSkillBody = z.infer<typeof shareSkillSchema>

async function handlePOST(request: Request, session: ApiSession, input: ShareSkillBody) {
  return pluginResponse(async () => {
    const userId = await pluginActor(request, {}, session)
    // Construct inside the handler so importing this route needs no pool.
    const { pool } = await import('@/lib/db')
    return await new WorkspaceSkillStore(pool).share(userId, input)
  })
}

export const POST = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, ShareSkillBody, 'optional'>(
  {
    route: '/api/skills/share',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    write: true,
    idempotency: 'optional',
    maxBodyBytes: 16_000,
    bodySchema: shareSkillSchema,
  },
  async ({ request, session, body, assertWorkspaceAllowed }) => {
    assertWorkspaceAllowed(body.workspaceId)
    return handlePOST(request, session, body)
  },
)

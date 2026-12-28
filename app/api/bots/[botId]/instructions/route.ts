import { z } from 'zod'
import { getBotInstructions, updateBotInstructions } from '@/app/actions/instructions'
import { botInstructionsSchema } from '@/lib/bot-settings'
import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { runInstructionRoute } from '@/lib/settings/instructions-http'
import { workspaceIdQuery } from '@/lib/workspace-selection'

const patchInstructionsBodySchema = z.strictObject({
  instructions: botInstructionsSchema,
  workspaceId: z.uuid().optional(),
})

type PatchInstructionsBody = z.infer<typeof patchInstructionsBodySchema>

export const GET = defineRoute<'session', 'pat-scoped', { botId: string }>(
  {
    route: '/api/bots/[botId]/instructions',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: workspaceIdQuery,
  },
  async ({ request, session, params, requestId }) => {
    const workspaceId = workspaceIdQuery({ request })
    if (workspaceId === null) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return runInstructionRoute({ request, session }, async () => getBotInstructions(params.botId, workspaceId))
  },
)

export const PATCH = defineRoute<'session', 'pat-scoped', { botId: string }, unknown, PatchInstructionsBody, 'optional'>(
  {
    route: '/api/bots/[botId]/instructions',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: workspaceIdQuery,
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: patchInstructionsBodySchema,
  },
  async ({ request, session, params, requestId, body, assertWorkspaceAllowed }) => {
    const workspaceId = workspaceIdQuery({ request })
    const bodyWorkspaceId = body.workspaceId?.toLowerCase()
    if (workspaceId === null || (workspaceId && bodyWorkspaceId && workspaceId !== bodyWorkspaceId)) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    const effectiveWorkspaceId = bodyWorkspaceId ?? workspaceId
    if (effectiveWorkspaceId) {
      assertWorkspaceAllowed(effectiveWorkspaceId)
    }
    return runInstructionRoute({ request, session }, async () => updateBotInstructions({
      botId: params.botId,
      instructions: body.instructions,
      workspaceId: effectiveWorkspaceId,
    }))
  },
)

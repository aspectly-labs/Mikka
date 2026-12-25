import { z } from 'zod'
import { getBotInstructions, updateBotInstructions } from '@/app/actions/instructions'
import { botInstructionsSchema } from '@/lib/bot-settings'
import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { runInstructionRoute } from '@/lib/settings/instructions-http'
import { selectedWorkspaceId } from '@/lib/workspace-selection'

const patchInstructionsBodySchema = z.strictObject({
  instructions: botInstructionsSchema,
  workspaceId: z.uuid().optional(),
})

type PatchInstructionsBody = z.infer<typeof patchInstructionsBodySchema>

function extractWorkspaceId({ request }: { request: Request }): string | undefined {
  const all = new URL(request.url).searchParams.getAll('workspaceId')
  if (all.length !== 1) return undefined
  return selectedWorkspaceId(all[0]) ?? undefined
}

function parseWorkspaceIdQuery(request: Request): { ok: true; workspaceId: string | undefined } | { ok: false } {
  const all = new URL(request.url).searchParams.getAll('workspaceId')
  if (all.length === 0) return { ok: true, workspaceId: undefined }
  if (all.length > 1) return { ok: false }
  const normalized = selectedWorkspaceId(all[0])
  return normalized ? { ok: true, workspaceId: normalized } : { ok: false }
}

export const GET = defineRoute<'session', 'pat-scoped', { botId: string }>(
  {
    route: '/api/bots/[botId]/instructions',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: extractWorkspaceId,
  },
  async ({ request, params, requestId }) => {
    const query = parseWorkspaceIdQuery(request)
    if (!query.ok) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return runInstructionRoute(request, async () => getBotInstructions(params.botId, query.workspaceId))
  },
)

export const PATCH = defineRoute<'session', 'pat-scoped', { botId: string }, unknown, PatchInstructionsBody, 'optional'>(
  {
    route: '/api/bots/[botId]/instructions',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: extractWorkspaceId,
    freshSession: true,
    write: true,
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: patchInstructionsBodySchema,
  },
  async ({ request, params, requestId, body, assertWorkspaceAllowed }) => {
    const query = parseWorkspaceIdQuery(request)
    if (!query.ok) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    const normalizedBodyWorkspaceId = body.workspaceId ? body.workspaceId.toLowerCase() : undefined
    if (query.workspaceId && normalizedBodyWorkspaceId && query.workspaceId !== normalizedBodyWorkspaceId) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    const effectiveWorkspaceId = normalizedBodyWorkspaceId ?? query.workspaceId
    if (effectiveWorkspaceId) {
      assertWorkspaceAllowed(effectiveWorkspaceId)
    }
    return runInstructionRoute(request, async () => updateBotInstructions({
      botId: params.botId,
      instructions: body.instructions,
      workspaceId: effectiveWorkspaceId,
    }))
  },
)

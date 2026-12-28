import { z } from 'zod'
import { getEnvironmentInstructions, updateEnvironmentInstructions } from '@/app/actions/instructions'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'
import { runInstructionRoute } from '@/lib/settings/instructions-http'

const patchEnvironmentInstructionsBodySchema = z.strictObject({
  instructions: z.string(),
  revision: z.number().int().positive().optional(),
})

type PatchEnvironmentInstructionsBody = z.infer<typeof patchEnvironmentInstructionsBodySchema>

export const GET = defineRoute<'session', 'pat-scoped', { workspaceId: string; environmentId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/environments/[environmentId]/instructions',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: ({ params }) => params.workspaceId,
  },
  ({ request, session, params }) => runInstructionRoute({ request, session }, async () =>
    getEnvironmentInstructions(params.workspaceId, params.environmentId)),
)

export const PATCH = defineRoute<'session', 'pat-scoped', { workspaceId: string; environmentId: string }, unknown, PatchEnvironmentInstructionsBody>(
  {
    route: '/api/workspaces/[workspaceId]/environments/[environmentId]/instructions',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    workspaceId: ({ params }) => params.workspaceId,
    freshSession: true,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    bodySchema: patchEnvironmentInstructionsBodySchema,
  },
  ({ request, session, params, body }) => runInstructionRoute({ request, session }, async () =>
    updateEnvironmentInstructions({
      workspaceId: params.workspaceId,
      environmentId: params.environmentId,
      instructions: body.instructions,
      ...(body.revision === undefined ? {} : { revision: body.revision }),
    })),
)

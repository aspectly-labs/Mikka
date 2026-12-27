import { z } from 'zod'
import { normalizeOpenArtifactOrigin, RICH_ARTIFACT_TYPES } from '@mikka/protocol/open-artifact'
import { readPublicOpenArtifactConfig } from '@/lib/artifacts/open-artifact-config'
import {
  defineRoute,
  NO_STORE_PRIVATE_HEADERS,
  routeError,
  routeJson,
} from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const RESPONSE_HEADERS = {
  ...NO_STORE_PRIVATE_HEADERS,
  'X-Content-Type-Options': 'nosniff',
} as const

const publicOpenArtifactConfigSchema = z.object({
  enabled: z.boolean(),
  hostOrigin: z.string().nullable(),
  enabledTypes: z.array(z.enum(RICH_ARTIFACT_TYPES)),
})

export const GET = defineRoute<'session', 'member'>(
  {
    route: '/api/artifacts/open-artifact/config',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'member',
  },
  async ({ request, requestId }) => {
    const searchParams = new URL(request.url).searchParams
    for (const key of searchParams.keys()) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: key,
        headers: RESPONSE_HEADERS,
      })
    }

    try {
      const parsed = publicOpenArtifactConfigSchema.safeParse(readPublicOpenArtifactConfig())
      if (!parsed.success) {
        return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
          requestId,
          headers: RESPONSE_HEADERS,
        })
      }
      const normalizedOrigin = parsed.data.hostOrigin ? normalizeOpenArtifactOrigin(parsed.data.hostOrigin) : null
      const enabled = parsed.data.enabled && normalizedOrigin !== null
      return routeJson(
        {
          enabled,
          hostOrigin: enabled ? normalizedOrigin : null,
          enabledTypes: enabled ? parsed.data.enabledTypes : [],
        },
        200,
        RESPONSE_HEADERS,
      )
    } catch (error) {
      console.error('Open Artifact config read failed', {
        name: error instanceof Error ? error.name : 'UnknownError',
        requestId,
      })
      return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
        requestId,
        headers: RESPONSE_HEADERS,
      })
    }
  },
)

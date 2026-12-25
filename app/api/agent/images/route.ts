import { z } from 'zod'
import { agentImageQuery, type AgentImageResult } from '@/lib/agent-images'
import { findCachedAgentImage } from '@/lib/agent-images-server'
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

const ALLOWED_IMAGE_HOSTS = new Set(['upload.wikimedia.org', 'thumb.wikimedia.org'])

function isAllowedHttpsUrl(raw: string, hosts: ReadonlySet<string>): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:'
      && hosts.has(parsed.hostname)
      && !parsed.port
      && !parsed.username
      && !parsed.password
  } catch {
    return false
  }
}

const agentImageResultSchema = z.object({
  src: z.string().refine(url => isAllowedHttpsUrl(url, ALLOWED_IMAGE_HOSTS)),
  width: z.number().int().positive().max(30_000),
  height: z.number().int().positive().max(30_000),
  title: z.string().max(300),
  source: z.string().refine(url => isAllowedHttpsUrl(url, new Set(['commons.wikimedia.org']))),
  author: z.string().max(300),
  license: z.string().min(1).max(300),
})

function sanitizeAgentImage(raw: unknown): AgentImageResult | null {
  if (raw === null || raw === undefined) return null
  const parsed = agentImageResultSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

async function handleAgentImagesGET(request: Request, requestId: string): Promise<Response> {
  const searchParams = new URL(request.url).searchParams
  for (const key of searchParams.keys()) {
    if (key !== 'q') {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: key,
        headers: RESPONSE_HEADERS,
      })
    }
  }

  const queries = searchParams.getAll('q')
  if (queries.length !== 1) {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
      requestId,
      param: 'q',
      headers: RESPONSE_HEADERS,
    })
  }

  const query = agentImageQuery.safeParse(queries[0])
  if (!query.success) {
    return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
      requestId,
      param: 'q',
      headers: RESPONSE_HEADERS,
    })
  }

  try {
    const found = await findCachedAgentImage(query.data, request.signal)
    return routeJson({ image: sanitizeAgentImage(found) }, 200, RESPONSE_HEADERS)
  } catch {
    return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 502 }), {
      requestId,
      headers: RESPONSE_HEADERS,
    })
  }
}

export const GET = defineRoute<'session', 'none'>(
  {
    route: '/api/agent/images',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
  },
  ({ request, requestId }) => handleAgentImagesGET(request, requestId),
)

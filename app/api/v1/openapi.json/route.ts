import { resolveAppOrigin } from '@/lib/auth-config'
import { runtimeEnv } from '@/lib/env/server'
import { INTEROP_EXPOSE_HEADERS } from '@/lib/interop/http'
import { buildInteropOpenApiSpec } from '@/lib/interop/openapi'
import { defineRoute } from '@/lib/primitives/define-route'

const HEADERS = {
  'Cache-Control': 'public, max-age=300',
  'X-Content-Type-Options': 'nosniff',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': INTEROP_EXPOSE_HEADERS,
}

/** Public machine-readable OpenAPI 3.1.0 specification for `/api/v1/**` and `/api/mcp`. */
export const GET = defineRoute(
  {
    route: '/api/v1/openapi.json',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request }) => {
    const origin = resolveAppOrigin(runtimeEnv()) ?? new URL(request.url).origin
    return Response.json(buildInteropOpenApiSpec(origin), { status: 200, headers: HEADERS })
  },
)

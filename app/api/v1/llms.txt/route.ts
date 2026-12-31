import { resolveAppOrigin } from '@/lib/auth-config'
import { runtimeEnv } from '@/lib/env/server'
import { INTEROP_EXPOSE_HEADERS } from '@/lib/interop/http'
import { renderInteropLlmsTxt } from '@/lib/interop/openapi'
import { defineRoute } from '@/lib/primitives/define-route'

const HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'public, max-age=300',
  'X-Content-Type-Options': 'nosniff',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': INTEROP_EXPOSE_HEADERS,
}

/** Public LLM-readable Markdown documentation for `/api/v1/**` and `/api/mcp`. */
export const GET = defineRoute(
  {
    route: '/api/v1/llms.txt',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request }) => {
    const origin = resolveAppOrigin(runtimeEnv()) ?? new URL(request.url).origin
    return new Response(renderInteropLlmsTxt(origin), { status: 200, headers: HEADERS })
  },
)

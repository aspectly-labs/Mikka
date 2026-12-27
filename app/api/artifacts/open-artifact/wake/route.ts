import type { z } from 'zod'
import {
  openArtifactWakeRequestSchema,
  openArtifactWakeSenderSchema,
} from '@mikka/protocol/open-artifact'
import {
  deliverOpenArtifactWake,
  verifyOpenArtifactBridgeHttpRequest,
  type VerifiedOpenArtifactBridgeRequest,
} from '@/lib/artifacts/open-artifact-bridge'
import {
  defineRoute,
  NO_STORE_PUBLIC_HEADERS,
  routeError,
  routeJson,
} from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const PUBLIC_RESPONSE_HEADERS = {
  ...NO_STORE_PUBLIC_HEADERS,
  'X-Content-Type-Options': 'nosniff',
} as const

const SAFE_PARAM_RE = /^[A-Za-z0-9_.-]{1,128}$/
const MAX_WAKE_DEDUPE_KEY_LENGTH = 200
const strictWakeRequestSchema = openArtifactWakeRequestSchema
  .extend({ from: openArtifactWakeSenderSchema.strict() })
  .strict()

function firstSafeIssueParam(error: z.ZodError, fallback = 'body'): string {
  const path = error.issues[0]?.path?.map(String).join('.') ?? ''
  return path && SAFE_PARAM_RE.test(path) ? path : fallback
}

export const POST = defineRoute<
  'webhook-signature',
  'none',
  Record<string, string>,
  VerifiedOpenArtifactBridgeRequest,
  undefined,
  'optional'
>(
  {
    route: '/api/artifacts/open-artifact/wake',
    auth: 'webhook-signature',
    origin: 'any',
    workspace: 'none',
    idempotency: 'optional',
    verifyWebhook: verifyOpenArtifactBridgeHttpRequest,
  },
  async ({ request, webhook, requestId, idempotencyKey }) => {
    if (!webhook) {
      return routeError(toMikkaErrorContract('AUTH_REQUIRED'), {
        requestId,
        headers: PUBLIC_RESPONSE_HEADERS,
      })
    }

    const searchParams = new URL(request.url).searchParams
    for (const key of searchParams.keys()) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: key,
        headers: PUBLIC_RESPONSE_HEADERS,
      })
    }

    const contentType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') {
      return routeJson({ ok: false, error: 'unsupportedMediaType' }, 415, PUBLIC_RESPONSE_HEADERS)
    }

    const parsed = strictWakeRequestSchema.safeParse(webhook.json)
    if (!parsed.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: firstSafeIssueParam(parsed.error),
        headers: PUBLIC_RESPONSE_HEADERS,
      })
    }

    if (idempotencyKey !== undefined) {
      if (idempotencyKey.length > MAX_WAKE_DEDUPE_KEY_LENGTH) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'Idempotency-Key',
          headers: PUBLIC_RESPONSE_HEADERS,
        })
      }
      if (parsed.data.dedupeKey !== undefined && parsed.data.dedupeKey !== idempotencyKey) {
        return routeError(toMikkaErrorContract('RESOURCE_CONFLICT'), {
          requestId,
          param: 'Idempotency-Key',
          headers: PUBLIC_RESPONSE_HEADERS,
        })
      }
    }

    const payload = idempotencyKey && !parsed.data.dedupeKey
      ? { ...parsed.data, dedupeKey: idempotencyKey }
      : parsed.data

    try {
      const result = await deliverOpenArtifactWake(payload)
      if (!result.ok) {
        const contractCode = result.status === 403
          ? 'WORKSPACE_ACCESS_DENIED'
          : result.status === 404
            ? 'RESOURCE_NOT_FOUND'
            : 'VALIDATION_ERROR'
        return routeError(toMikkaErrorContract(contractCode), {
          requestId,
          headers: PUBLIC_RESPONSE_HEADERS,
        })
      }
      return routeJson(result, 200, PUBLIC_RESPONSE_HEADERS)
    } catch (error) {
      console.error('Open Artifact wake delivery failed', {
        name: error instanceof Error ? error.name : 'UnknownError',
        requestId,
      })
      return routeError(toMikkaErrorContract('INTERNAL_ERROR'), {
        requestId,
        headers: PUBLIC_RESPONSE_HEADERS,
      })
    }
  },
)

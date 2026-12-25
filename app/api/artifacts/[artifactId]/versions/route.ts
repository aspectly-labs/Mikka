import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { actionErrorStatus } from '@/lib/action-status'
// semantic-lint-allow: no-direct-tenant-sql — module import path, not SQL
import { artifactSaveVersionPayload } from '@/lib/artifacts/share-input'
// semantic-lint-allow: no-direct-tenant-sql — module import path, not SQL
import { saveArtifactVersion } from '@/lib/artifacts/store'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import {
  defineRoute,
  NO_STORE_PRIVATE_HEADERS,
  routeError,
  routeJson,
} from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { artifactOutsideToken } from '@/lib/tokens/scope'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { WorkspaceError } from '@/lib/workspace-error'

const RESPONSE_HEADERS = {
  ...NO_STORE_PRIVATE_HEADERS,
  'X-Content-Type-Options': 'nosniff',
} as const

const SAFE_PARAM_RE = /^[A-Za-z0-9_.-]{1,128}$/

function firstSafeIssueParam(error: z.ZodError, fallback = 'body'): string {
  const path = error.issues[0]?.path?.map(String).join('.') ?? ''
  return path && SAFE_PARAM_RE.test(path) ? path : fallback
}

async function parseJsonRequestBody(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 415 }> {
  const contentType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') return { ok: false, status: 415 }
  if (!request.body) return { ok: false, status: 400 }
  try {
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.byteLength === 0) return { ok: false, status: 400 }
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { ok: true, value: JSON.parse(decoded) }
  } catch {
    return { ok: false, status: 400 }
  }
}

/**
 * `POST /api/artifacts/<artifactId>/versions`: saves an authenticated workspace
 * user's inline edit to an owned native Markdown artifact as a new immutable
 * version (`latestVersion + 1`). Enforces the same tenant/token/editability
 * and optimistic concurrency guarantees as the server action and Desktop RPC.
 */
export const POST = defineRoute<
  'mobile-or-session',
  'pat-scoped',
  { artifactId: string }
>(
  {
    // semantic-lint-allow: no-direct-tenant-sql — route template literal, not SQL
    route: '/api/artifacts/[artifactId]/versions',
    auth: 'mobile-or-session',
    origin: 'native-mobile-allowed',
    workspace: 'pat-scoped',
    write: true,
    freshSession: true,
    // Bounded cleanly above ARTIFACT_MAX_BYTES.markdown (1_000_000) + 128 KiB JSON overhead.
    maxBodyBytes: 1_000_000 + 128 * 1024,
  },
  async ({ request, user, params, requestId, tokenWorkspaceId, requestedWorkspaceId, assertWorkspaceAllowed }) => {
    const searchParams = new URL(request.url).searchParams
    for (const key of searchParams.keys()) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: key,
        headers: RESPONSE_HEADERS,
      })
    }

    const id = z.uuid().safeParse(params.artifactId)
    if (!id.success) {
      return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), {
        requestId,
        param: 'artifactId',
        headers: RESPONSE_HEADERS,
      })
    }

    try {
      if (await artifactOutsideToken(user, id.data)) {
        return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), {
          requestId,
          headers: RESPONSE_HEADERS,
        })
      }

      const body = await parseJsonRequestBody(request)
      if (!body.ok) {
        if (body.status === 415) {
          return routeJson({ error: 'validationGeneric' }, 415, RESPONSE_HEADERS)
        }
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'body',
          headers: RESPONSE_HEADERS,
        })
      }
      const parsed = artifactSaveVersionPayload.safeParse(body.value)
      if (!parsed.success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: firstSafeIssueParam(parsed.error),
          headers: RESPONSE_HEADERS,
        })
      }

      const context = await loadWorkspaceContext(tokenWorkspaceId ?? requestedWorkspaceId ?? undefined, user)
      assertWorkspaceAllowed(context.workspace.id)
      const authorName = user.name?.trim() || user.email?.trim() || 'User'

      const saved = await saveArtifactVersion(
        {
          id: user.id,
          authorName,
          [tokenWorkspace]: context.workspace.id,
          [enterprisePrincipal]: user[enterprisePrincipal],
        },
        id.data,
        parsed.data,
      )
      if ('error' in saved) {
        if (saved.error === 'version_conflict') {
          return routeJson(
            {
              error: 'artifactVersionConflict',
              code: 'version_conflict',
              ...(saved.currentVersion === undefined
                ? {}
                : { currentVersion: saved.currentVersion, params: { currentVersion: saved.currentVersion } }),
            },
            409,
            RESPONSE_HEADERS,
          )
        }
        if (saved.error === 'not_found') {
          return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), {
            requestId,
            headers: RESPONSE_HEADERS,
          })
        }
        if (saved.error === 'not_editable') {
          return routeJson({ error: 'artifactNotEditable' }, 422, RESPONSE_HEADERS)
        }
        if (saved.error === 'too_large') {
          return routeError(toMikkaErrorContract('MESSAGE_TOO_LONG'), {
            requestId,
            param: 'content',
            headers: RESPONSE_HEADERS,
          })
        }
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'content',
          headers: RESPONSE_HEADERS,
        })
      }
      return routeJson(saved, 201, RESPONSE_HEADERS)
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      if (error instanceof ActionFailureError) {
        const status = error.code === 'workspaceAccessDenied' ? 403 : actionErrorStatus(error.code)
        return routeJson(
          { error: error.code, ...(error.params ? { params: error.params } : {}) },
          status,
          RESPONSE_HEADERS,
        )
      }
      console.error('Artifact version save failed', {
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

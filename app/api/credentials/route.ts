import { z } from 'zod'
import { canonicalOrigin, CredentialError, secretText } from '@mikka/protocol/credential-contracts'
import { checkCredentialRequest, credentialFailure, privateHeaders } from '@mikka/protocol/credential-http'
import { freshSessionRoute } from '@/lib/fresh-session'
import { savedCredentialsRoute } from '@/lib/credentials/route'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const deleteCredentialSchema = z.object({
  origin: z.string().max(2048).refine(value => {
    try {
      canonicalOrigin(value)
      return true
    } catch {
      // boundary-fallback: canonicalOrigin throws on malformed or non-HTTPS origin; Zod refine maps rejection to 400 validation error
      return false
    }
  }, { message: 'Invalid HTTPS origin' }),
  username: secretText,
}).strict()

type DeleteCredentialBody = z.infer<typeof deleteCredentialSchema>

function replayValidatedJsonRequest(request: Request, body: DeleteCredentialBody): Request {
  const headers = new Headers(request.headers)
  headers.delete('content-length')
  return new Request(request.url, {
    method: request.method,
    headers,
    body: JSON.stringify(body),
    signal: request.signal,
  })
}

const credentialAuthRequired = () => Response.json(
  { error: 'credential_auth_required' },
  { status: 401, headers: privateHeaders },
)

const credentialCsrfRejected = () => Response.json(
  { error: 'credential_csrf_rejected' },
  { status: 403, headers: privateHeaders },
)

export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/credentials',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    onAuthFailure: credentialAuthRequired,
  },
  ({ request, requestId }) => {
    if (new URL(request.url).searchParams.size > 0) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'query',
        headers: privateHeaders,
      })
    }
    return savedCredentialsRoute(request)
  },
)

// Naturally idempotent in PostgreSQL (`UPDATE credentials SET revoked_at=now() ... AND revoked_at IS NULL`);
// always runs full `credentialActor` authorization and never short-circuits re-saved credentials in RAM.
const DELETEBody = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, DeleteCredentialBody, 'optional'>(
  {
    route: '/api/credentials',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    freshSession: true,
    write: true,
    idempotency: 'optional',
    maxBodyBytes: 12_288,
    bodySchema: deleteCredentialSchema,
    onOriginFailure: credentialCsrfRejected,
    onAuthFailure: credentialAuthRequired,
  },
  async ({ request, body, requestId }) => {
    if (new URL(request.url).searchParams.size > 0) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'query',
        headers: privateHeaders,
      })
    }
    try {
      checkCredentialRequest(request)
      if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
        throw new CredentialError('credential_json_required', 415)
      }
    } catch (error) {
      return credentialFailure(error)
    }

    const validatedBody: DeleteCredentialBody = {
      origin: canonicalOrigin(body.origin),
      username: body.username,
    }
    return savedCredentialsRoute(replayValidatedJsonRequest(request, validatedBody))
  },
)

// Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
export const DELETE = freshSessionRoute(DELETEBody)

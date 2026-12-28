import { z } from 'zod'
import { canonicalOrigin, CredentialError, secretText } from '@mikka/protocol/credential-contracts'
import { checkCredentialRequest, credentialFailure, privateHeaders } from '@mikka/protocol/credential-http'
import { workspaceSessionStillValid } from '@/lib/http-security'
import { credentialActor, credentialStore } from '@/lib/credentials/runtime'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const MAX_BODY_BYTES = 12_288
const MAX_ORIGIN_LENGTH = 2048
const deleteCredentialSchema = z.object({
  origin: z.string().max(MAX_ORIGIN_LENGTH).transform((value, ctx) => {
    try {
      return canonicalOrigin(value)
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Invalid HTTPS origin' })
      return z.NEVER
    }
  }),
  username: secretText,
}).strict()

type DeleteCredentialBody = z.infer<typeof deleteCredentialSchema>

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
  async ({ request, requestId, session, requestedWorkspaceId }) => {
    if (new URL(request.url).searchParams.size > 0) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'query',
        headers: privateHeaders,
      })
    }
    try {
      const actor = await credentialActor(session, requestedWorkspaceId)
      return Response.json({ logins: await credentialStore.list(actor) }, { headers: privateHeaders })
    } catch (error) {
      return credentialFailure(error)
    }
  },
)

// Naturally idempotent in PostgreSQL (`UPDATE credentials SET revoked_at=now() ... AND revoked_at IS NULL`);
// always runs full `credentialActor` authorization and never short-circuits re-saved credentials in RAM.
export const DELETE = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, DeleteCredentialBody, 'optional'>(
  {
    route: '/api/credentials',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: MAX_BODY_BYTES,
    bodySchema: deleteCredentialSchema,
    onOriginFailure: credentialCsrfRejected,
    onAuthFailure: credentialAuthRequired,
  },
  async ({ request, body, requestId, session, requestedWorkspaceId }) => {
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
      if (!await workspaceSessionStillValid(request, session)) return credentialAuthRequired()
      const actor = await credentialActor(session, requestedWorkspaceId)
      // IDNA can expand the origin. Bound the canonical payload as well as the wire bytes.
      if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) throw new CredentialError('credential_body_too_large', 413)
      if (body.origin.length > MAX_ORIGIN_LENGTH) throw new CredentialError('credential_submission_invalid', 400)
      return Response.json(await credentialStore.remove(actor, body.origin, body.username), { headers: privateHeaders })
    } catch (error) {
      return credentialFailure(error)
    }
  },
)

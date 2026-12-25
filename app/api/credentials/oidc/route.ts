import { freshSessionRoute } from '@/lib/fresh-session'
import { getVercelOidcToken } from '@vercel/oidc'
import { randomUUID } from 'node:crypto'
import { CredentialError } from '@mikka/protocol/credential-contracts'
import { assumeVercelRole, awsKms, seal } from '@mikka/credential-security/kms'
import { checkCredentialRequest, credentialFailure, privateHeaders } from '@mikka/protocol/credential-http'
import { defineRoute } from '@/lib/primitives/define-route'
import { readEnv, runtimeEnv } from '@/lib/env/server'

export const maxDuration = 60
/** Vercel deployment protection controls access to this Preview-only probe.
 * It returns four authorization booleans, no credentials or account data. */
// Preview-only 404 gate intentionally precedes exact-origin + custom header CSRF validation in checkCredentialRequest.
const POSTBody = defineRoute(
  { auth: 'public', origin: 'any', workspace: 'none' },
  async ({ request }) => {
    try {
      if (readEnv('VERCEL_ENV') !== 'preview') throw new CredentialError('credential_denied', 404)
      checkCredentialRequest(request)
      const env = runtimeEnv()
      const ownRole = await assumeVercelRole('app', env).then(
        () => true,
        () => {
          // boundary-fallback: preview OIDC probe reports STS AssumeRole failure for app role as boolean false
          return false
        },
      )
      const crossRole = await assumeVercelRole('broker', env).then(
        () => true,
        () => {
          // boundary-fallback: preview OIDC isolation probe expects cross-role STS AssumeRole denial as boolean false
          return false
        },
      )
      const context = { userId: 'preview-kms-probe', credentialId: randomUUID(), origin: 'https://example.com' }
      const envelope = await seal(awsKms('app', env), context, Buffer.from('mikka-preview-kms-probe'))
      const brokerUrl = new URL(readEnv('CREDENTIAL_BROKER_URL') ?? '')
      if (brokerUrl.protocol !== 'https:' || !brokerUrl.hostname.endsWith('.vercel.app')) throw new CredentialError()
      const previewBypass = readEnv('CREDENTIAL_BROKER_PREVIEW_BYPASS')
      const response = await fetch(new URL('/api/oidc', brokerUrl), { method: 'POST', headers: {
        Authorization: `Bearer ${await getVercelOidcToken()}`, 'Content-Type': 'application/json',
        ...(previewBypass ? { 'x-vercel-protection-bypass': previewBypass } : {}),
      }, body: JSON.stringify({ context, envelope }), redirect: 'error', signal: AbortSignal.timeout(30_000), cache: 'no-store' })
      if (!response.ok) throw new CredentialError()
      const broker = await response.json()
      if (typeof broker.ownRole !== 'boolean' || typeof broker.crossRole !== 'boolean' || typeof broker.sameContext !== 'boolean' || typeof broker.wrongOwnerRejected !== 'boolean') throw new CredentialError()
      return Response.json({ app: { ownRole, crossRole }, broker: { ownRole: broker.ownRole, crossRole: broker.crossRole, sameContext: broker.sameContext, wrongOwnerRejected: broker.wrongOwnerRejected } }, { headers: privateHeaders })
    } catch (error) { return credentialFailure(error) }
  },
)

// Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
export const POST = freshSessionRoute(POSTBody)

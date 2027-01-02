import { getVercelOidcToken } from '@vercel/oidc'
import { randomUUID } from 'node:crypto'
import { CredentialError } from '@mikka/protocol/credential-contracts'
import { assumeVercelRole, awsKms, seal } from '@mikka/credential-security/kms'
import { checkCredentialRequest, credentialFailure, privateHeaders } from '@mikka/protocol/credential-http'
import { defineRoute } from '@/lib/primitives/define-route'
import { readEnv, runtimeEnv } from '@/lib/env/server'

async function probeRoleAssumption(
  role: 'app' | 'broker',
  env: ReturnType<typeof runtimeEnv>,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
  try {
    await assumeVercelRole(role, env)
    return { ok: true }
  } catch (error) {
    return { ok: false, error }
  }
}

export const maxDuration = 60
/** Vercel deployment protection controls access to this Preview-only probe.
 * It returns four authorization booleans, no credentials or account data. */
// Preview-only 404 gate intentionally precedes exact-origin + custom header CSRF validation in checkCredentialRequest.
export const POST = defineRoute(
  { auth: 'public', origin: 'any', workspace: 'none', freshSession: true },
  async ({ request }) => {
    try {
      if (readEnv('VERCEL_ENV') !== 'preview') throw new CredentialError('credential_denied', 404)
      checkCredentialRequest(request)
      const env = runtimeEnv()
      const ownProbe = await probeRoleAssumption('app', env)
      if (!ownProbe.ok) {
        console.warn('[credentials/oidc] Own role assumption probe failed', {
          errorName: ownProbe.error instanceof Error ? ownProbe.error.name : 'UnknownError',
        })
      }
      const crossProbe = await probeRoleAssumption('broker', env)
      const ownRole = ownProbe.ok
      const crossRole = crossProbe.ok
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

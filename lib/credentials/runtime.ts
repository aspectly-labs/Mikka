import 'server-only'
import { notifySubagentEvents } from '@/lib/computer/event-log'
import type { LiveScope } from '@/lib/live/scope'
import { getVercelOidcToken } from '@vercel/oidc'
import type { ApiSession } from '@/lib/api-auth'
import { pool } from '@/lib/db'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { resolveSubagentBrowserTarget, resolveThreadBrowserTarget } from '@/lib/cloud-computer/subagent-browser'
import { canonicalOrigin, CredentialError } from '@mikka/protocol/credential-contracts'
import type { BrowserCaller } from './actors'
import { credentialKms } from './kms'
import { isCloudEdition } from '@/lib/edition'
import { safeErrorSummary } from '../primitives/cleanup'
import { readJsonBodyResult } from '../primitives/http-body'
import { parseJsonResult } from '../primitives/json'
import { CredentialStore } from './store'
import type { BrowserTarget } from '@mikka/credential-security/access'
import { credentialVaultEnabled } from './feature'
import { cloudflareCredentialToken, credentialRuntimeEnvironment } from '@mikka/protocol/credential-identity'
import { readEnv, runtimeEnv } from '@/lib/env/server'

export const credentialStore = new CredentialStore(pool, credentialKms('app'))

/** Resolve membership after credential-specific request checks so vault refusals stay private. */
export async function credentialActor(session: ApiSession, requestedWorkspaceId: string | null) {
  if (!credentialVaultEnabled()) throw new CredentialError()
  const { workspace } = await loadWorkspaceContext(requestedWorkspaceId ?? undefined, session.user)
  const auditActor = session.tokenWorkspaceId
    ? { type: 'token' as const, id: session.session.id.replace(/^pat:/, ''), name: 'Personal access token' }
    : { type: 'user' as const, id: session.user.id, name: session.user.name || session.user.id }
  return { userId: session.user.id, workspaceId: workspace.id, auditActor }
}

export async function login(caller: BrowserCaller, site: string, submittedUsername?: string, options?: { forcePassword?: boolean }) {
  if (!credentialVaultEnabled()) throw new CredentialError()
  const origin = canonicalOrigin(site)
  await credentialStore.authorize(caller)
  const target: BrowserTarget = await resolveCredentialBrowser(caller)
  if (!caller.subagentId || !target.observedInputs?.length || target.origin !== origin) throw new CredentialError()
  const { proposeCredentialOperation } = await import('@/lib/cloud-computer/credential-reviews')
  return proposeCredentialOperation(credentialStore.pool, caller, target, { submittedUsername, forcePassword: options?.forcePassword })
}

export async function resolveCredentialBrowser(caller: BrowserCaller) {
  const target = caller.subagentId
    ? await resolveSubagentBrowserTarget({ ...caller, subagentId: caller.subagentId })
    : caller.runId ? await resolveThreadBrowserTarget({ ...caller, runId: caller.runId }) : null
  if (!target) throw new CredentialError('credential_denied', 404)
  return target
}

async function brokerErrorCode(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []; let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 4096) { await reader.cancel(); return null }
      chunks.push(value)
    }
    const parsed = parseJsonResult(Buffer.concat(chunks).toString('utf8'))
    return parsed.ok && parsed.value && typeof parsed.value === 'object' ? (parsed.value as { error?: unknown }).error : null
  } catch (error) {
    console.warn('[credentials] broker error body read failed', safeErrorSummary(error))
    return null
  } finally { reader.releaseLock() }
}

export async function executeCredentialLease(lease: string, origin: string, scope: LiveScope) {
  if (!isCloudEdition()) {
    const { fillCredential } = await import('@mikka/credential-security/fill')
    const result = await fillCredential(pool, lease, { kms: credentialKms('broker') })
    if (result.origin !== origin) throw new CredentialError('credential_outcome_unknown', 409)
    if (result.status !== 'guarded') notifySubagentEvents(scope)
    return result
  }
  const environment = runtimeEnv()
  const cloudflare = credentialRuntimeEnvironment(environment)
  const broker = new URL(cloudflare ? 'https://broker.internal' : readEnv('CREDENTIAL_BROKER_URL') ?? '')
  if (!cloudflare && (broker.protocol !== 'https:' || !broker.hostname.endsWith('.vercel.app') || broker.pathname !== '/' || broker.username || broker.password || broker.search || broker.hash)) throw new CredentialError()
  let dispatched = false, responseReceived = false
  try {
    const identity = cloudflare ? await cloudflareCredentialToken(environment) : await getVercelOidcToken()
    const previewBypass = !cloudflare ? readEnv('CREDENTIAL_BROKER_PREVIEW_BYPASS') : undefined
    dispatched = true
    const response = await fetch(new URL('/api/fill', broker), { method: 'POST', headers: {
      'Content-Type': 'application/json', ...(identity ? { Authorization: `Bearer ${identity}` } : {}),
      ...(previewBypass ? { 'x-vercel-protection-bypass': previewBypass } : {}),
    }, body: JSON.stringify({ lease }), redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(40_000) })
    responseReceived = true
    if (!response.ok) {
      if (response.status >= 500) { await response.body?.cancel(); throw new CredentialError('credential_outcome_unknown', 409) }
      if (response.status === 409) {
        if (await brokerErrorCode(response) === 'credential_outcome_unknown') throw new CredentialError('credential_outcome_unknown', 409)
      } else await response.body?.cancel()
      throw new Error()
    }
    // Do not forward arbitrary responses from another process to the model.
    const body = await readJsonBodyResult(response)
    const result = body.ok && body.value && typeof body.value === 'object' ? body.value as { status?: unknown; origin?: unknown } : null
    if (!result || typeof result.status !== 'string' || !['submitted', 'session_applied', 'guarded'].includes(result.status) || result.origin !== origin) throw new CredentialError('credential_outcome_unknown', 409)
    // The broker's success response follows its event COMMIT. Keep the gateway
    // credential and Next lifecycle in the app; the isolated broker needs neither.
    if (result.status !== 'guarded') notifySubagentEvents(scope)
    return { status: result.status as 'submitted' | 'session_applied' | 'guarded', origin }
  } catch (error) {
    if (error instanceof CredentialError && error.code === 'credential_outcome_unknown') throw error
    if (dispatched && !responseReceived) throw new CredentialError('credential_outcome_unknown', 409, { cause: error })
    throw new CredentialError(undefined, undefined, { cause: error })
  }
}

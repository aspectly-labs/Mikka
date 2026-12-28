import { z } from 'zod'
import { assertSameOrigin, CredentialError, submitSchema, otpSchema } from '@mikka/protocol/credential-contracts'
import type { RouteContext } from '@/lib/primitives/define-route'
import { checkCredentialRequest, credentialBody, credentialFailure, privateHeaders } from '@mikka/protocol/credential-http'
import { credentialActor, credentialStore, login, executeCredentialLease, resolveCredentialBrowser } from './runtime'
import { and, eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { agentRuns } from '@/lib/db/schema'

type CredentialParams = { runId: string } | { botId: string; id: string }

export async function credentialRoute(context: RouteContext<'session', 'pat-scoped', CredentialParams>, action: 'challenge' | 'submit' | 'login') {
  const { request, params, session, requestedWorkspaceId } = context
  try {
    checkCredentialRequest(request)
    const actor = await credentialActor(session, requestedWorkspaceId)
    const denied = () => new CredentialError('credential_denied', 404)
    let identity
    if ('runId' in params) {
      const { runId } = params
      if (!z.uuid().safeParse(runId).success) throw denied()
      const [run] = await db.select({ botId: agentRuns.botId }).from(agentRuns)
        .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, actor.userId), eq(agentRuns.workspaceId, actor.workspaceId))).limit(1)
      if (!run?.botId) throw denied()
      identity = { botId: run.botId, runId }
    } else {
      if (!z.uuid().safeParse(params.botId).success || !z.uuid().safeParse(params.id).success) throw denied()
      identity = { botId: params.botId, subagentId: params.id }
    }
    const caller = { ...actor, ...identity }
    await credentialStore.authorize(caller)
    if (action === 'submit') {
      const parsed = z.union([submitSchema, otpSchema]).safeParse(await credentialBody(request))
      if (!parsed.success) throw new CredentialError('credential_submission_invalid', 400)
      // Resolve the actual browser before accepting an account/site binding.
      let origin: string, lease: string | undefined
      try {
        const target = await resolveCredentialBrowser(caller)
        origin = target.origin
        assertSameOrigin(origin, parsed.data.origin)
        if ('code' in parsed.data) lease = await credentialStore.otpLease(caller, parsed.data, target)
        else await credentialStore.save(caller, parsed.data)
      } finally {
        if ('code' in parsed.data) parsed.data.code = ''
        else parsed.data.password = ''
      }
      const result = lease !== undefined
        ? await executeCredentialLease(lease, origin, { ownerId: caller.userId, workspaceId: caller.workspaceId })
        : await login(caller, origin, parsed.data.username)
      return Response.json(result, { headers: privateHeaders })
    }
    const parsed = z.object({ site: z.string().max(2048), ...(action === 'login' ? { forcePassword: z.boolean().optional() } : {}) }).strict().safeParse(await credentialBody(request))
    if (!parsed.success) throw new CredentialError('credential_submission_invalid', 400)
    const target = await resolveCredentialBrowser(caller)
    assertSameOrigin(target.origin, parsed.data.site)
    const result = action === 'challenge' ? await credentialStore.challenge(caller, target.origin) : await login(caller, target.origin, undefined, { forcePassword: 'forcePassword' in parsed.data && parsed.data.forcePassword === true })
    return Response.json(result, { headers: privateHeaders })
  } catch (error) { return credentialFailure(error) }
}

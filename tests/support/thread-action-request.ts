import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequestScope, runRequestScope } from '../../apps/api/src/context'
import { WORKSPACE_SELECTION_HEADER } from '../../lib/workspace-selection'

export async function inRequest<T>(request: Request, work: () => Promise<T>) {
  const scope = createRequestScope(request)
  try { return await runRequestScope(scope, work) }
  finally { await scope.after.finish() }
}

/** Use the signed session cache and its real database-backed upgrade on human writes. */
export async function threadActionSession(userId: string, workspaceId: string, email = userId + '@example.invalid') {
  const { auth } = await import('../../lib/auth')
  const context = await auth.$context
  const password = randomUUID() + randomUUID()
  await context.internalAdapter.createAccount({ userId, accountId: userId, providerId: 'credential', password: await context.password.hash(password) })
  const origin = process.env.BETTER_AUTH_URL ?? 'http://localhost:3000'
  const signIn = async () => {
    const login = await auth.api.signInEmail({ body: { email, password }, headers: new Headers({ origin }), returnHeaders: true })
    const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    const headers = { origin, cookie, [WORKSPACE_SELECTION_HEADER]: workspaceId }
    const session = await auth.api.getSession({ headers: new Headers(headers) })
    assert.ok(session)
    assert.equal(session.user.id, userId)
    return { headers, sessionId: session.session.id, run: <T>(work: () => Promise<T>) => inRequest(new Request(origin, { headers }), work) }
  }
  return { ...await signIn(), signIn }
}

import { boundedBytes } from '@mikka/protocol/bounded-json'
import { getTaskPresentations } from '@/app/actions/task-domain'
import { actAs } from '@/lib/acting-user'
import { ActionFailureError } from '@/lib/action-error'
import { json, unauthorized } from '@/lib/mobile-api'
import { taskPresentationsInput } from '@/lib/task-presentation-input'
import { WorkspaceError } from '@/lib/workspace-error'
import { defineRoute } from '@/lib/primitives/define-route'
import type { ApiSession } from '@/lib/api-auth'


/** Native Cookie transport for the existing bounded Task presentation reader. */
async function handlePOST(request: Request, user: ApiSession['user']) {

  if (!request.body) return json({ error: 'invalidRequest' }, 400)
  const bytes = await boundedBytes(request.body, 16_384)
  if (!bytes) return json({ error: 'bodyTooLarge' }, 413)
  let input: unknown
  try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { return json({ error: 'invalidRequest' }, 400) }
  const parsed = taskPresentationsInput.safeParse(input)
  if (!parsed.success) return json({ error: 'invalidRequest' }, 400)

  try {
    // Pass the original reader so non-enumerable principal/PAT symbols survive.
    return json(await actAs(user, () => getTaskPresentations(parsed.data)))
  } catch (error) {
    if (error instanceof ActionFailureError && error.code === 'authRequired') return unauthorized()
    if (error instanceof WorkspaceError || (error instanceof ActionFailureError && error.code === 'workspaceAccessDenied'))
      return json({ error: 'workspaceAccessDenied' }, 403)
    throw error
  }
}

export const POST = defineRoute<'mobile-or-session', 'pat-scoped'>(
  {
    route: '/api/mobile/task-presentations',
    auth: 'mobile-or-session',
    origin: 'native-mobile-allowed',
    workspace: 'pat-scoped', write: true,
  },
  async ({ request, user }) => handlePOST(request, user),
)

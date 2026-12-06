import { withRequestLog } from '@/lib/request-log'
import { getTranslations } from '@/lib/intl/i18n-server'
import { RouteResponse } from '@/lib/server-runtime/server'
import { getApiSession } from '@/lib/api-auth'
import { loadWorkspaceSwitcher } from '@/lib/workspace-switcher'
import { WorkspaceError } from '@/lib/workspace-error'
import { defineRoute } from '@/lib/primitives/define-route'
import { workspaceSwitcherError, workspaceSwitcherSuccess } from '@mikka/protocol/workspace-switcher'

class WorkspaceSwitcherOutputError extends Error {
  constructor() { super('Workspace switcher output drifted from its frozen contract'); this.name = 'WorkspaceSwitcherOutputError' }
}

const headers = { 'Cache-Control': 'private, no-store' }
const failure = (status: number, error: string, code: 'authRequired' | 'workspaceAccessDenied' | 'workspaceMembershipSuspended' | 'workspaceReadFailed') =>
  RouteResponse.json(workspaceSwitcherError.parse({ error, code }), { status, headers })

async function handleGET(request: Request) {
  const i18nText = await getTranslations();
  try {
    const session = await getApiSession({ headers: request.headers })
    if (!session?.user) return failure(401, 'authRequired', 'authRequired')
    const output = await loadWorkspaceSwitcher(session)
    if (!workspaceSwitcherSuccess.safeParse(output).success) throw new WorkspaceSwitcherOutputError()
    return RouteResponse.json(output, { headers })
  } catch (error) {
    if (error instanceof WorkspaceError) {
      return failure(403, i18nText("FeatureCopy.c_6a0f7116"), error.code === 'workspaceMembershipSuspended' ? 'workspaceMembershipSuspended' : 'workspaceAccessDenied')
    }
    console.error('Workspace switcher could not be loaded', error instanceof Error ? error.name : 'UnknownError')
    return failure(500, 'workspaceReadFailed', 'workspaceReadFailed')
  }
}

const GETBody = withRequestLog('/api/workspace/switcher', handleGET)

export const GET = defineRoute<'public', 'none'>(
  {
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  ({ request }) => GETBody(request),
)

import { getTranslations } from '@/lib/intl/i18n-server'
import { RouteResponse } from '@/lib/server-runtime/server'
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

async function workspaceDenied(error: WorkspaceError) {
  const i18nText = await getTranslations()
  return failure(403, i18nText('FeatureCopy.c_6a0f7116'), error.code === 'workspaceMembershipSuspended' ? 'workspaceMembershipSuspended' : 'workspaceAccessDenied')
}

function readFailed(error: unknown) {
  console.error('Workspace switcher could not be loaded', error instanceof Error ? error.name : 'UnknownError')
  return failure(500, 'workspaceReadFailed', 'workspaceReadFailed')
}

export const GET = defineRoute(
  {
    route: '/api/workspace/switcher',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    onAuthFailure: () => failure(401, 'authRequired', 'authRequired'),
    onAuthError: readFailed,
    onWorkspaceError: workspaceDenied,
  },
  async ({ session }) => {
    try {
      const output = await loadWorkspaceSwitcher(session)
      if (!workspaceSwitcherSuccess.safeParse(output).success) throw new WorkspaceSwitcherOutputError()
      return RouteResponse.json(output, { headers })
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      return readFailed(error)
    }
  },
)

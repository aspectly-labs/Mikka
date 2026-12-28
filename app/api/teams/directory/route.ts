import { getTranslations } from '@/lib/intl/i18n-server'
import { z } from 'zod'
import { actAs } from '@/lib/acting-user'
import { loadTeamDirectory } from '@/app/actions/teams'
import { WorkspaceError } from '@/lib/workspace-error'
import { defineRoute, routeJson } from '@/lib/primitives/define-route'
import { teamAuthRequired, teamWorkspaceDenied } from '../request'

export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/teams/directory',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    onAuthFailure: teamAuthRequired,
    onWorkspaceError: teamWorkspaceDenied,
  },
  async ({ request, user, tokenWorkspaceId, assertWorkspaceAllowed }) => {
    const i18nText = await getTranslations()
    const workspaceId = new URL(request.url).searchParams.get('workspace') ?? tokenWorkspaceId
    if (workspaceId && !z.uuid().safeParse(workspaceId).success) return routeJson({ error: i18nText('FeatureCopy.c_b87b9c8f') }, 400)
    try {
      if (workspaceId) assertWorkspaceAllowed(workspaceId)
      return routeJson(await actAs(user, () => loadTeamDirectory(workspaceId)))
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      return routeJson({ error: i18nText('FeatureCopy.c_d7d814ec') }, 500)
    }
  },
)

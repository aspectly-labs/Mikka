import { getTranslations } from '@/lib/intl/i18n-server'
import { z } from 'zod'
import { actAs } from '@/lib/acting-user'
import { listTeamMembers } from '@/app/actions/teams'
import { WorkspaceError } from '@/lib/workspace-error'
import { defineRoute, routeJson } from '@/lib/primitives/define-route'
import { teamAuthRequired, teamWorkspaceDenied } from '../../request'

export const GET = defineRoute<'session', 'pat-scoped', { teamId: string }>(
  {
    route: '/api/teams/[teamId]/members',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    onAuthFailure: teamAuthRequired,
    onWorkspaceError: teamWorkspaceDenied,
  },
  async ({ request, user, tokenWorkspaceId, params: { teamId } }) => {
    const i18nText = await getTranslations()
    if (!z.uuid().safeParse(teamId).success) return routeJson({ error: i18nText('FeatureCopy.c_424dce2c') }, 400)
    try {
      const includeTaskCount = new URL(request.url).searchParams.get('include') === 'task-count'
      return routeJson(await actAs(user, () => listTeamMembers(teamId, tokenWorkspaceId, includeTaskCount)))
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      return routeJson({ error: i18nText('FeatureCopy.c_411f8090') }, 500)
    }
  },
)

import { repositoryPullDirectory } from '@/lib/github/pull-directory'
import { pullPageInput } from '@/lib/pull-directory'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullQuery, repositoryRead } from '../request'

export const GET = defineRoute(
  { auth: 'public', origin: 'any', workspace: 'none', freshSession: true },
  repositoryRead(
    '/api/integrations/github/repositories/pulls',
    pullQuery(pullPageInput),
    async (userId, input, budget) => {
      const page = await repositoryPullDirectory(userId, input, budget)
      return { ...page, viewerId: userId }
    },
  ),
)

import { repositoryPullDirectory } from '@/lib/github/pull-directory'
import { pullPageInput } from '@/lib/pull-directory'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullQuery, repositoryAuthRequired, repositoryRead } from '../request'

export const GET = defineRoute<'human-session-only', 'none'>(
  { route: '/api/integrations/github/repositories/pulls', auth: 'human-session-only', origin: 'any', workspace: 'none', freshSession: true, onAuthFailure: repositoryAuthRequired },
  repositoryRead(
    pullQuery(pullPageInput),
    async (userId, input, budget) => {
      const page = await repositoryPullDirectory(userId, input, budget)
      return { ...page, viewerId: userId }
    },
  ),
)

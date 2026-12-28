import { readPullDetail } from '@/lib/github/pull-detail'
import { pullDetailQuery } from '@/lib/pull-directory'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullQuery, repositoryAuthRequired, repositoryRead } from '../../request'

export const GET = defineRoute<'human-session-only', 'none'>(
  { route: '/api/integrations/github/repositories/pulls/detail', auth: 'human-session-only', origin: 'any', workspace: 'none', freshSession: true, onAuthFailure: repositoryAuthRequired },
  repositoryRead(
    pullQuery(pullDetailQuery),
    async (userId, { repo, number }, budget) => {
      const detail = await readPullDetail(userId, repo, Number(number), budget)
      return { ...detail, viewerId: userId }
    },
  ),
)

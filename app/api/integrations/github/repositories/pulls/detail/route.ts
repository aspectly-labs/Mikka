import { readPullDetail } from '@/lib/github/pull-detail'
import { pullDetailQuery } from '@/lib/pull-directory'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullQuery, repositoryRead } from '../../request'

export const GET = defineRoute(
  { auth: 'public', origin: 'any', workspace: 'none', freshSession: true },
  repositoryRead(
    '/api/integrations/github/repositories/pulls/detail',
    pullQuery(pullDetailQuery),
    async (userId, { repo, number }, budget) => {
      const detail = await readPullDetail(userId, repo, Number(number), budget)
      return { ...detail, viewerId: userId }
    },
  ),
)

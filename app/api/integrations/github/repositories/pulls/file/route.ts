import { readPullRequestFileContents } from '@/lib/github/user-access'
import { pullFileQuery } from '@/lib/pull-directory'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullQuery, repositoryRead } from '../../request'

export const GET = defineRoute(
  { auth: 'public', origin: 'any', workspace: 'none', freshSession: true },
  repositoryRead(
    '/api/integrations/github/repositories/pulls/file',
    pullQuery(pullFileQuery),
    (userId, { repo, ...file }, budget) => readPullRequestFileContents(userId, repo, file, budget),
  ),
)

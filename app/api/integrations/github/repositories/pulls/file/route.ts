import { readPullRequestFileContents } from '@/lib/github/user-access'
import { pullFileQuery } from '@/lib/pull-directory'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullQuery, repositoryAuthRequired, repositoryRead } from '../../request'

export const GET = defineRoute<'human-session-only', 'none'>(
  { route: '/api/integrations/github/repositories/pulls/file', auth: 'human-session-only', origin: 'any', workspace: 'none', freshSession: true, onAuthFailure: repositoryAuthRequired },
  repositoryRead(
    pullQuery(pullFileQuery),
    (userId, { repo, ...file }, budget) => readPullRequestFileContents(userId, repo, file, budget),
  ),
)

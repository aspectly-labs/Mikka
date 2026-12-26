import { postPullIssueComment, pullActionsDependencies } from '@/lib/github/pull-actions'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullIssueCommentInput } from '@/lib/pull-directory'
import { pullMutation, reviewRefusalStatus } from '../mutation'

export const maxDuration = 60

/** Posts a top-level discussion comment on a pull request as the signed-in person. */
export const POST = defineRoute<'human-session-only', 'none'>(
  {
    route: '/api/integrations/github/repositories/pulls/comments',
    auth: 'human-session-only',
    origin: 'native-mobile-allowed',
    workspace: 'none',
    freshSession: true,
    write: true,
  },
  pullMutation(
    pullIssueCommentInput,
    (userId, input, budget) => postPullIssueComment(userId, input, pullActionsDependencies(budget)),
    result => result.kind === 'commented' ? 200 : reviewRefusalStatus(result.code),
    'Pull request issue comment failed',
  ),
)

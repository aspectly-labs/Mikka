import { replyToPullThread, pullActionsDependencies } from '@/lib/github/pull-actions'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullThreadReplyInput } from '@/lib/pull-directory'
import { pullMutation, threadRefusalStatus } from '../../mutation'

export const maxDuration = 60

/** Replies to an inline pull request review thread as the signed-in person. */
export const POST = defineRoute<'human-session-only', 'none'>(
  {
    route: '/api/integrations/github/repositories/pulls/threads/reply',
    auth: 'human-session-only',
    origin: 'native-mobile-allowed',
    workspace: 'none',
    freshSession: true,
    write: true,
  },
  pullMutation(
    pullThreadReplyInput,
    (userId, input, budget) => replyToPullThread(userId, input, pullActionsDependencies(budget)),
    result => result.kind === 'replied' ? 200 : threadRefusalStatus(result.code),
    'Pull request thread reply failed',
  ),
)

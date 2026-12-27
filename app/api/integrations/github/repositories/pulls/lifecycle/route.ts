import { mutatePullLifecycle, pullActionsDependencies } from '@/lib/github/pull-actions'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullLifecycleInput } from '@/lib/pull-directory'
import { pullMutation } from '../mutation'

export const maxDuration = 60

/** Executes PR lifecycle mutations (draft/ready, close/reopen, update branch) as the signed-in person. */
export const POST = defineRoute<'human-session-only', 'none'>(
  {
    route: '/api/integrations/github/repositories/pulls/lifecycle',
    auth: 'human-session-only',
    origin: 'native-mobile-allowed',
    workspace: 'none',
    freshSession: true,
    write: true,
  },
  pullMutation(
    pullLifecycleInput,
    (userId, input, budget) => mutatePullLifecycle(userId, input, pullActionsDependencies(budget)),
    result => {
      if (result.kind === 'updated') return 200
      return result.code === 'githubPullAuthorizationRequired' || result.code === 'githubPullForbidden' ? 403 : 409
    },
    'Pull request lifecycle mutation failed',
  ),
)

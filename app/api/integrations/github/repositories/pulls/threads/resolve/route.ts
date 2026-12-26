import { setPullThreadResolved, pullActionsDependencies } from '@/lib/github/pull-actions'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullThreadResolveInput } from '@/lib/pull-directory'
import { pullMutation, threadRefusalStatus } from '../../mutation'

export const maxDuration = 60

/** Resolves or unresolves a pull request review thread as the signed-in person. */
export const POST = defineRoute<'human-session-only', 'none'>(
  {
    route: '/api/integrations/github/repositories/pulls/threads/resolve',
    auth: 'human-session-only',
    origin: 'native-mobile-allowed',
    workspace: 'none',
    freshSession: true,
    write: true,
  },
  pullMutation(
    pullThreadResolveInput,
    (userId, input, budget) => setPullThreadResolved(userId, input, pullActionsDependencies(budget)),
    result => result.kind === 'updated' ? 200 : threadRefusalStatus(result.code),
    'Pull request thread resolution failed',
  ),
)

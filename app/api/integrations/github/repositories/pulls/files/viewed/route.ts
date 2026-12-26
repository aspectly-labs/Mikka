import { setPullFileViewed, pullActionsDependencies } from '@/lib/github/pull-actions'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullFileViewedInput } from '@/lib/pull-directory'
import { pullMutation, reviewRefusalStatus } from '../../mutation'

export const maxDuration = 60

/** Syncs a changed file's Viewed / Unviewed state on GitHub for the signed-in person. */
export const POST = defineRoute<'human-session-only', 'none'>(
  {
    route: '/api/integrations/github/repositories/pulls/files/viewed',
    auth: 'human-session-only',
    origin: 'native-mobile-allowed',
    workspace: 'none',
    freshSession: true,
    write: true,
  },
  pullMutation(
    pullFileViewedInput,
    (userId, input, budget) => setPullFileViewed(userId, input, pullActionsDependencies(budget)),
    result => result.kind === 'updated' ? 200 : reviewRefusalStatus(result.code),
    'Pull request file viewed sync failed',
  ),
)

import { mergePullRequest, pullMergeDependencies } from '@/lib/github/pull-merge'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullMergeInput } from '@/lib/pull-directory'
import { repositoryAuthRequired } from '../../request'
import { pullMutation } from '../mutation'

export const maxDuration = 60

const merge = pullMutation(
  pullMergeInput,
  (userId, input, budget) => mergePullRequest(userId, input, pullMergeDependencies(budget)),
  result => {
    if (result.kind === 'merged') return 200
    if (result.kind === 'needs_confirm') return 409
    return result.code === 'githubMergeAuthorizationRequired' || result.code === 'githubMergeForbidden' ? 403 : 409
  },
  'Pull request merge failed',
)

export const POST = defineRoute<'human-session-only', 'none'>(
  { route: '/api/integrations/github/repositories/pulls/merge', auth: 'human-session-only', origin: 'native-mobile-allowed', workspace: 'none', freshSession: true, onAuthFailure: repositoryAuthRequired },
  merge,
)

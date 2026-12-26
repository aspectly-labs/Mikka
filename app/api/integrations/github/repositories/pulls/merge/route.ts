import { mergePullRequest, pullMergeDependencies } from '@/lib/github/pull-merge'
import { writeAllowed } from '@/lib/mobile-api'
import { defineRoute, NO_STORE_PRIVATE_HEADERS as headers } from '@/lib/primitives/define-route'
import { pullMergeInput } from '@/lib/pull-directory'
import { repositorySession } from '../../request'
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

export const POST = defineRoute(
  { auth: 'public', origin: 'any', workspace: 'none', freshSession: true },
  repositorySession('/api/integrations/github/repositories/pulls/merge', async (request, user) => {
    if (!writeAllowed(request)) return Response.json({ error: 'originNotAllowed' }, { status: 403, headers })
    return merge({ request, user })
  }),
)

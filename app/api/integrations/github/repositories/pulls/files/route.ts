import { z } from 'zod'
import { readPullRequestFiles } from '@/lib/github/user-access'
import { pullFilesQuery } from '@/lib/pull-directory'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullQuery, repositoryAuthRequired, repositoryRead } from '../../request'

export const GET = defineRoute<'human-session-only', 'none'>(
  { route: '/api/integrations/github/repositories/pulls/files', auth: 'human-session-only', origin: 'any', workspace: 'none', freshSession: true, onAuthFailure: repositoryAuthRequired },
  repositoryRead(
    pullQuery(pullFilesQuery.extend({ format: z.literal('patch').optional() })),
    (userId, { repo, number, format }, budget) =>
      readPullRequestFiles(userId, repo, Number(number), budget, format === 'patch' ? { includePatch: true } : undefined),
  ),
)

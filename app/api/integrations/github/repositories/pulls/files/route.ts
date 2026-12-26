import { z } from 'zod'
import { readPullRequestFiles } from '@/lib/github/user-access'
import { pullFilesQuery } from '@/lib/pull-directory'
import { defineRoute } from '@/lib/primitives/define-route'
import { pullQuery, repositoryRead } from '../../request'

export const GET = defineRoute(
  { auth: 'public', origin: 'any', workspace: 'none', freshSession: true },
  repositoryRead(
    '/api/integrations/github/repositories/pulls/files',
    pullQuery(pullFilesQuery.extend({ format: z.literal('patch').optional() })),
    (userId, { repo, number, format }, budget) =>
      readPullRequestFiles(userId, repo, Number(number), budget, format === 'patch' ? { includePatch: true } : undefined),
  ),
)

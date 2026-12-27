import { repositorySchema } from '@/lib/github/repository-input'
import { readRepositoryBranches } from '@/lib/github/user-access'
import { defineRoute } from '@/lib/primitives/define-route'
import { repositoryRead } from '../request'

export const GET = defineRoute(
  { auth: 'public', origin: 'any', workspace: 'none', freshSession: true },
  repositoryRead(
    '/api/integrations/github/repositories/branches',
    params => {
      const name = repositorySchema.safeParse(params.get('repository'))
      const page = params.get('page') ?? '1'
      if (!name.success || !/^[1-9]\d{0,6}$/.test(page)) return null
      return { repository: name.data, page: Number(page) }
    },
    (userId, { repository, page }, budget) => readRepositoryBranches(userId, repository, page, budget),
  ),
)

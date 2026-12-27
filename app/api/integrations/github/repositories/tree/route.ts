import { workspacePath } from '@mikka/protocol/coding-workspace'
import { repositorySchema } from '@/lib/github/repository-input'
import { readRepositoryTree } from '@/lib/github/user-access'
import { defineRoute } from '@/lib/primitives/define-route'
import { repositoryAuthRequired, repositoryRead } from '../request'

export const GET = defineRoute<'human-session-only', 'none'>(
  { route: '/api/integrations/github/repositories/tree', auth: 'human-session-only', origin: 'any', workspace: 'none', freshSession: true, onAuthFailure: repositoryAuthRequired },
  repositoryRead(
    params => {
      const name = repositorySchema.safeParse(params.get('repository'))
      const ref = params.get('ref') ?? 'HEAD'
      if (!name.success || !ref || !workspacePath.safeParse(ref).success || ref.includes(' ')) return null
      return { repository: name.data, ref }
    },
    (userId, { repository, ref }, budget) => readRepositoryTree(userId, repository, ref, budget),
  ),
)

import type { AuthResult } from 'eve/channels/auth'
import { z } from 'zod'
import { evaluationBindingId } from './evaluation-context'
import { eveEventSubscriptionsEnabled } from './integration-events'

const repositoryName = z.string().regex(/^[a-z0-9_.-]+$/)
const subscriptionInput = z.object({ owner: repositoryName, repo: repositoryName })

export async function canSubscribeGitHub(auth: AuthResult | null | undefined, sessionId: string, input: unknown, delivery?: { repositoryId: number; installationId: number }) {
  const parsed = subscriptionInput.safeParse(input)
  if (!eveEventSubscriptionsEnabled() || !parsed.success || evaluationBindingId(auth)) return false
  const [{ assertSessionScope, scopeFromAuth }, { repositoryAvailable }, { githubRepositoryReadCredential, GitHubAccessError }] = await Promise.all([
    import('./scope'),
    // semantic-lint-allow: no-direct-tenant-sql — This import reuses the workspace repository authorization check and contains no SQL.
    import('../workspace-admin/bots'),
    import('../github/user-access'),
  ])
  try {
    const scope = scopeFromAuth(auth)
    if (scope.surface === 'factory') return false
    await assertSessionScope(scope, sessionId)
    const repository = `v2/github.com/${parsed.data.owner}/${parsed.data.repo}`
    if (!await repositoryAvailable(scope.workspaceId, repository)) return false
    const credential = await githubRepositoryReadCredential(scope.ownerId, repository, { deadline: Date.now() + 15_000 })
    return !delivery || (credential.repository.id === String(delivery.repositoryId) &&
      credential.repository.installationId === String(delivery.installationId))
  } catch (error) {
    if (error instanceof GitHubAccessError && error.status < 500) return false
    if (error instanceof Error && ['authRequired', 'notFound', 'botNotFound', 'workspaceAccessDenied'].includes(error.message)) return false
    throw error
  }
}

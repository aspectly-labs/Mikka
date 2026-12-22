import 'server-only'
import { cloudGitHubCredential, useCloudGitHub } from './cloud'
import { githubTokenForUser, githubRepositoryReadCredential } from './user-access'
import { linkedGitHubAccountId } from './repository-installation'
import { readGitHubAppConfig, type GitHubAppConfig } from './app-config'
import { githubAppJwt } from '@/lib/suggestions/github-redelivery'
import { GitHubAccessError } from './user-access-error'

export async function githubMachineConfigured(userId: string): Promise<boolean> {
  return await useCloudGitHub(userId) || Boolean(await linkedGitHubAccountId(userId))
}

type MachineCredential = { token: string; expiresAt: Date | null; githubAccountId?: string; installationId?: string }

const checkoutPermissions = { contents:'read', pull_requests:'read' } as const

/** Use GitHub's own capability enforcement. A token qualified only by a
 * server-side read lookup may still have write permissions and is not safe to
 * hand to a read-only worker. Require a single repository in the receipt. */
async function issueReadOnlyCheckout(config: GitHubAppConfig, repository: { id: string; installationId: string }, fetcher: typeof fetch): Promise<MachineCredential> {
  const id = Number(repository.id)
  if (!config.id || !config.pem || !/^[1-9]\d*$/.test(repository.installationId) ||
    !Number.isSafeInteger(id) || id <= 0 || String(id) !== repository.id) throw new GitHubAccessError('githubNotConfigured', 503)
  const unavailable = () => new GitHubAccessError('githubUnavailable', 502)
  let value: unknown
  try {
    const response = await fetcher(`https://api.github.com/app/installations/${repository.installationId}/access_tokens`, {
      method:'POST', redirect:'error', cache:'no-store', signal:AbortSignal.timeout(10_000),
      headers:{ authorization:`Bearer ${githubAppJwt(config.id, config.pem)}`, accept:'application/vnd.github+json',
        'x-github-api-version':'2022-11-28', 'content-type':'application/json', 'user-agent':'Mikka' },
      body:JSON.stringify({ repository_ids:[id], permissions:checkoutPermissions }),
    })
    if (response.status !== 201) { await response.body?.cancel(); throw unavailable() }
    value = await response.json()
  } catch { throw unavailable() }
  if (!value || typeof value !== 'object') throw unavailable()
  const { token, expires_at, repositories, permissions } = value as Record<string, unknown>
  const expiry = typeof expires_at === 'string' ? Date.parse(expires_at) : NaN
  const now = Date.now()
  if (typeof token !== 'string' || token.length > 4096 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) ||
    !Number.isFinite(expiry) || expiry <= now || expiry > now + 65 * 60_000 ||
    !Array.isArray(repositories) || repositories.length !== 1 || repositories[0]?.id !== id ||
    !permissions || typeof permissions !== 'object' || Array.isArray(permissions) ||
    (permissions as Record<string, unknown>).contents !== 'read' ||
    Object.entries(permissions).some(([key, access]) => !['contents','pull_requests','metadata'].includes(key) || access !== 'read'))
    throw unavailable()
  return { token, expiresAt:new Date(expiry), installationId:repository.installationId }
}

/** Self-owned App → explicitly linked cloud capability → legacy environment OAuth.
 * A read-only worker receives only a provider-verified restricted installation
 * credential. No linked-broker or owner-token fallback can widen this scope. */
export async function githubMachineCredential(userId: string, options: { remoteKey?: string; minValidityMs?: number; readOnly?: true } = {}): Promise<MachineCredential> {
  if (options.readOnly) {
    if (!options.remoteKey) throw new GitHubAccessError('githubRepositoryForbidden', 403)
    const config = await readGitHubAppConfig()
    if (!config.id || !config.pem || await useCloudGitHub(userId)) throw new GitHubAccessError('githubNotConfigured', 503)
    const access = await githubRepositoryReadCredential(userId, options.remoteKey)
    if (access.kind !== 'user') throw new GitHubAccessError('githubNotConfigured', 503)
    return issueReadOnlyCheckout(config, access.repository, fetch)
  }
  const cloud = await cloudGitHubCredential(userId, options.remoteKey)
  return cloud ?? githubTokenForUser(userId, options)
}

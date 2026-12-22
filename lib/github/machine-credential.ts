import 'server-only'
import { cloudGitHubCredential, useCloudGitHub } from './cloud'
import { githubTokenForUser } from './user-access'
import { linkedGitHubAccountId } from './repository-installation'
import { GitHubAccessError } from './user-access-error'

export async function githubMachineConfigured(userId: string): Promise<boolean> {
  return await useCloudGitHub(userId) || Boolean(await linkedGitHubAccountId(userId))
}

/** Self-owned App → explicitly linked cloud capability → legacy environment OAuth.
 * Read-only Work Threads only use the existing broker's repository-restricted
 * read grant. Do not fall back to the owner's ordinary OAuth credential. */
export async function githubMachineCredential(userId: string, options: { remoteKey?: string; minValidityMs?: number; readOnly?: true } = {}): Promise<{ token: string; expiresAt: Date | null; githubAccountId?: string; installationId?: string }> {
  const cloud = await cloudGitHubCredential(userId, options.remoteKey, undefined, options.readOnly)
  if (options.readOnly && !cloud) throw new GitHubAccessError('githubNotConfigured', 503)
  return cloud ?? githubTokenForUser(userId, options)
}

import 'server-only'
import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import { CodingWorkspaceError, type RunWorktreeIdentity } from '@mikka/protocol/coding-workspace'
import { pool } from '../../db'
import { workspacePool } from '../../workspace-db'
import { maskDeep } from '../../secrets/mask'
import { workspaceSessionStillValid } from '@/lib/http-security'
import { runWorkspaceHeaders as headers, runWorkspaceHttp, type RunWorkspaceInput } from '../http'
import { canonicalRepositoryKey } from '../repositories'
import { assertRepositoryScopeKey, withReviewTransaction } from '../diff/authority'
import { reviewMasks } from '../diff/batch-store'

export { gitEnvelope } from '../http'
export type GitInput = RunWorkspaceInput
export type GitResult = { value: object; live?: RunWorktreeIdentity | null }

/** Strip server-internal fields (the exact reverted bytes) before serializing. */
function publicValue(value: object) {
  if ('afterContentBase64' in value) {
    const { afterContentBase64: _internal, ...rest } = value as Record<string, unknown>
    return rest
  }
  return value
}

export function gitHttp(work: (input: GitInput) => Promise<GitResult>, options: { bodyBytes?: number } = {}) {
  return runWorkspaceHttp('git', async context => {
    const { request, session, actor, runId, repoId, repositoryKey } = context
    if (repositoryKey !== undefined) await assertRepositoryScopeKey(pool, workspacePool, actor, runId, repoId, repositoryKey, request.signal)
    const result = await work(context)
    if (!await workspaceSessionStillValid(request, session)) return Response.json({ ok: false, code: 'authRequired' }, { status: 401, headers })
    const live = result.live ?? undefined
    return await withReviewTransaction(pool, workspacePool, actor, runId, repoId, async (client, scope) => {
      if (repositoryKey !== undefined && canonicalRepositoryKey(scope.identity.repositoryKey) !== repositoryKey)
        throw new CodingWorkspaceError('workspace_not_found')
      if (live && (live.runId !== scope.identity.runId || live.repoId !== scope.identity.repoId
        || live.ownerId !== scope.identity.ownerId || live.workspaceId !== scope.identity.workspaceId
        || live.repositoryKey !== scope.identity.repositoryKey))
        throw new CodingWorkspaceError('workspace_not_found')
      const value = publicValue(result.value)
      const masks = await reviewMasks(actor, scope)
      if (masks.some(mask => !isDeepStrictEqual(maskDeep(value, mask), value)))
        throw new CodingWorkspaceError('workspace_path_unavailable')
      return Response.json(value, { headers })
    }, live ? { live, signal: request.signal } : { historical: true, signal: request.signal })
  }, options.bodyBytes)
}

export const gitPagination = z.strictObject({ workspaceId: z.uuid().optional(), repoId: z.uuid(),
  cursor: z.string().max(256).optional(), limit: z.coerce.number().int().min(1).max(50).optional() })

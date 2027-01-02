import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { diffFilePatch, diffSnapshot, WorkspaceReviewError } from '@mikka/protocol/coding-workspace-review'
import { pool } from '../../db'
import { workspacePool } from '../../workspace-db'
import { maskDeep } from '../../secrets/mask'
import { workspaceSessionStillValid } from '@/lib/http-security'
import { runWorkspaceHeaders as headers, runWorkspaceHttp, type RunWorkspaceInput } from '../http'
import { canonicalRepositoryKey } from '../repositories'
import { assertRepositoryScopeKey, withReviewTransaction } from './authority'
import { reviewMasks } from './batch-store'
import type { DiffDependencies } from './service'
import { readDiffSnapshot, readStoredDiffFile } from './store'
import { secretMaskerFor } from '../../secrets/runtime'
import { githubDiffProvider } from './github'
import { nativeReviewPolicyMatches } from './github-native'

type Input = RunWorkspaceInput & { deps: DiffDependencies; snapshotId?: string }

export function reviewHttp(work: (input: Input) => Promise<unknown>, options: { sourceFile?: boolean; nativeReview?: boolean } = {}) {
  return runWorkspaceHttp('diff', async (context, snapshotId) => {
    const { request, session, actor, runId, repoId, repositoryKey } = context
    if (repositoryKey !== undefined) await assertRepositoryScopeKey(pool, workspacePool, actor, runId, repoId, repositoryKey, request.signal)
    const result = await work({ ...context, snapshotId, deps: { database: pool, membership: workspacePool,
      external: githubDiffProvider(pool, actor.userId, request.signal) } })
    if (!await workspaceSessionStillValid(request, session)) return Response.json({ ok: false, code: 'authRequired' }, { status: 401, headers })
    // The provider/device wait has ended. Hold current authority through the
    // final mask observation and synchronous serialization of protected data.
    return await withReviewTransaction(pool, workspacePool, actor, runId, repoId, async (client, scope) => {
      if (repositoryKey !== undefined && canonicalRepositoryKey(scope.identity.repositoryKey) !== repositoryKey)
        throw new CodingWorkspaceError('workspace_not_found')
      let value = result as Record<string, unknown>
      const selected = snapshotId ? await readDiffSnapshot(client, scope, snapshotId)
        : value.snapshot ? diffSnapshot.parse(value.snapshot) : undefined
      if (selected && (!isDeepStrictEqual(selected.identity, scope.identity) || selected.taskId !== scope.taskId))
        throw new CodingWorkspaceError('workspace_not_found')
      let proofPolicy: string | undefined
      if (options.sourceFile) {
        const file = diffFilePatch.parse(value.file)
        if (!selected || file.snapshotId !== selected.id || file.sourceVersion !== selected.revision.version)
          throw new WorkspaceReviewError('workspace_snapshot_outdated')
        const proofMask = await secretMaskerFor({ workspaceId: actor.workspaceId, ownerId: scope.identity.ownerId })
        const stored = await readStoredDiffFile(client, scope, selected, file.file.path, proofMask)
        if (stored.file.fileVersion !== file.file.fileVersion) throw new WorkspaceReviewError('workspace_snapshot_outdated')
        proofPolicy = proofMask.sourcePolicy
        value = { file: stored.patch ?? { ...file, file: stored.file, format: 'unavailable', patch: null, hunks: [] } }
      }
      const masks = await reviewMasks(actor, scope)
      if ((options.sourceFile && (!proofPolicy || proofPolicy !== masks[0]!.sourcePolicy))
        || (options.nativeReview && !nativeReviewPolicyMatches(value.review, masks))
        || masks.some(mask => !isDeepStrictEqual(maskDeep(value, mask), value)))
        throw new CodingWorkspaceError('workspace_path_unavailable')
      return Response.json({ ok: true, ...value }, { headers })
    }, { signal: request.signal })
  })
}

export const reviewPageQuery = z.strictObject({ workspaceId: z.uuid().optional(), repoId: z.uuid(),
  cursor: z.string().max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(), unreviewed: z.enum(['true', 'false']).optional() })

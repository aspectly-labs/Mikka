import { z } from 'zod'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { ActionFailureError } from '@/lib/action-error'
import { citationSources } from '@/lib/coordinator/store'
import { pool } from '@/lib/db'
import { RpcConflictError } from '@/lib/desktop-rpc/conflict'
import { headers } from '@/lib/server-runtime/headers'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { getUserId, getWorkspaceReader, readableThread, threadColumns, threadIdentityColumns, type ChainSummary, type threadReviewActor } from './agents-auth'

type ThreadGitScope = {
  actor: Awaited<ReturnType<typeof threadReviewActor>>
  runId: string
  repoId: string
}

async function threadSessionAuthority(issueId: string | null, runId: string) {
  const { row, user } = await readableThread(issueId, runId, threadIdentityColumns)
  if (row.userId !== user.id || !issueId) return null
  const [{ getApiSession }, { workspacePool }, { resolveTaskReviewAuthority }] = await Promise.all([
    import('@/lib/api-auth'), import('@/lib/workspace-db'), import('@/lib/coding-workspace/review-authority')])
  const session = await getApiSession({ headers: await headers(), query: { disableCookieCache: true, disableRefresh: true } })
  if (!session) throw new ActionFailureError('authRequired')
  return { session, workspacePool, resolve: resolveTaskReviewAuthority, runId: row.id }
}

export async function listThreadReviewSessionsImpl(issueId: string | null, runId: string) {
  const ctx = await threadSessionAuthority(issueId, runId)
  if (!ctx) return null
  return ctx.resolve(pool, ctx.workspacePool, ctx.session, issueId!, { runId: ctx.runId }, async (authority, client) => {
    const { rows } = await client.query<{ id: string; kind: string; name: string; expiresAt: Date; createdAt: Date }>(
      `SELECT id,kind,name,"expiresAt","createdAt" FROM coding_review_sessions
        WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "revokedAt" IS NULL AND "expiresAt">clock_timestamp()
        ORDER BY kind,name`, [authority.runId, authority.ownerId, authority.workspaceId])
    return rows.map(r => ({ id: r.id, kind: r.kind, name: r.name, expiresAt: r.expiresAt.toISOString(), createdAt: r.createdAt.toISOString() }))
  })
}

export async function openThreadTerminalImpl(issueId: string | null, runId: string, input?: { name?: string }) {
  const ctx = await threadSessionAuthority(issueId, runId)
  if (!ctx) return null
  return ctx.resolve(pool, ctx.workspacePool, ctx.session, issueId!, { runId: ctx.runId }, async (authority, client) => {
    if (authority.machineKind !== 'cloud') throw new ActionFailureError('runNotFound')
    const { beginReviewSession } = await import('@/lib/coding-workspace/review-sessions')
    const lease = await beginReviewSession(authority, { kind: 'terminal', name: input?.name ?? '' }, client)
    return { id: lease.id, name: input?.name ?? '', expiresAt: lease.expiresAt }
  })
}

export async function closeThreadTerminalImpl(issueId: string | null, runId: string, input: { id: string; name?: string }) {
  const ctx = await threadSessionAuthority(issueId, runId)
  if (!ctx) return null
  const authority = await ctx.resolve(pool, ctx.workspacePool, ctx.session, issueId!, { runId: ctx.runId },
    async (current, client) => {
      const { readReviewSession } = await import('@/lib/coding-workspace/review-sessions')
      const lease = await readReviewSession(current, { kind: 'terminal', id: input.id, name: input.name ?? '' }, client)
      return lease ? current : null
    })
  if (!authority) return { closed: false }
  const { revokeReviewSession } = await import('@/lib/coding-workspace/review-sessions')
  const result = await revokeReviewSession(authority, { kind: 'terminal', id: input.id })
  return { closed: !result.pending }
}

export async function openThreadBrowserImpl(issueId: string | null, runId: string, input?: { port?: number }) {
  const ctx = await threadSessionAuthority(issueId, runId)
  if (!ctx) return null
  const session = ctx.session
  const { resolveTaskReviewAuthority } = await import('@/lib/coding-workspace/review-authority')
  const { beginReviewSession, readReviewSession, revokeReviewSession } = await import('@/lib/coding-workspace/review-sessions')
  const { resumeReviewMachine } = await import('@/lib/coding-workspace/review-machine')
  const { prepareRunPreview, issueRunPreview } = await import('@/lib/coding-workspace/preview/runtime')
  const { isPreviewPort } = await import('@/lib/coding-workspace/preview/port')
  const port = input?.port
  if (port !== undefined && !isPreviewPort(port)) throw new ActionFailureError('runNotFound')
  const parentOrigin = `https://${(await headers()).get('host')}`
  const signal = AbortSignal.timeout(50_000)
  let authority = await resolveTaskReviewAuthority(pool, ctx.workspacePool, session, issueId!, { runId: ctx.runId })
  const fence = () => ({ runId: authority.runId, bindingId: authority.bindingId })
  const lease = await resolveTaskReviewAuthority(pool, ctx.workspacePool, session, issueId!, fence(),
    async (current, client) => { authority = current; return beginReviewSession(current, { kind: 'preview' }, client) })
  try {
    await resumeReviewMachine(authority, lease, signal)
    const result = await prepareRunPreview(authority, { ...(port !== undefined ? { port } : {}), expiresAt: lease.expiresAt, ...(authority.sponsoredPlacement ? { lease } : {}) })
    if (!result.running) {
      await revokeReviewSession(authority, { kind: 'preview', id: lease.id })
      return { running: false as const }
    }
    const confirmed = await resolveTaskReviewAuthority(pool, ctx.workspacePool, session, issueId!, fence(),
      async (current, client) => { authority = current; return readReviewSession(current, { kind: 'preview', id: lease.id }, client) })
    if (!confirmed || confirmed.id !== lease.id) throw new ActionFailureError('runNotFound')
    const preview = await issueRunPreview(result, parentOrigin, { id: confirmed.id,
      expiresAt: new Date(Math.min(Date.parse(confirmed.expiresAt), Date.parse(result.expiresAt))).toISOString() })
    const still = await resolveTaskReviewAuthority(pool, ctx.workspacePool, session, issueId!, fence(),
      async (current, client) => readReviewSession(current, { kind: 'preview', id: lease.id }, client))
    if (!still) throw new ActionFailureError('runNotFound')
    return { id: lease.id, url: preview.url, expiresAt: lease.expiresAt }
  } catch (cause) {
    try {
      await revokeReviewSession(authority, { kind: 'preview', id: lease.id })
    } catch {
      // boundary-fallback: preview lease cleanup on setup failure must not mask the primary error
    }
    throw cause
  }
}

export async function closeThreadBrowserImpl(issueId: string | null, runId: string, input: { id: string }) {
  const ctx = await threadSessionAuthority(issueId, runId)
  if (!ctx) return null
  const authority = await ctx.resolve(pool, ctx.workspacePool, ctx.session, issueId!, { runId: ctx.runId },
    async (current, client) => {
      const { readReviewSession } = await import('@/lib/coding-workspace/review-sessions')
      const lease = await readReviewSession(current, { kind: 'preview', id: input.id }, client)
      return lease ? current : null
    })
  if (!authority) return { closed: false }
  const { revokeReviewSession } = await import('@/lib/coding-workspace/review-sessions')
  const result = await revokeReviewSession(authority, { kind: 'preview', id: input.id })
  return { closed: !result.pending }
}

export async function retryAllQuotaPausedRunsImpl(): Promise<{ runId: string; retried: boolean }[]> {
  const userId = await getUserId()
  const { pausedQuotaRuns, retryQuotaPausedRun } = await import('@/lib/run-quota')
  const results: { runId: string; retried: boolean }[] = []
  for (const runId of await pausedQuotaRuns(userId)) {
    try { await retryQuotaPausedRun(userId, runId); results.push({ runId, retried: true }) }
    catch { results.push({ runId, retried: false }) }
  }
  return results
}

export async function getThreadGitStatusImpl(scope: ThreadGitScope | null) {
  if (!scope) return null
  const { getRunGitStatus } = await import('@/lib/coding-workspace/git/service')
  const { workspacePool } = await import('@/lib/workspace-db')
  return (await getRunGitStatus({ database: pool, membership: workspacePool }, scope.actor, scope.runId, scope.repoId)).value
}

export async function getThreadGitHistoryImpl(scope: ThreadGitScope | null, input?: { cursor?: string; limit?: number }) {
  if (!scope) return null
  const { listRunGitHistory } = await import('@/lib/coding-workspace/git/service')
  const { workspacePool } = await import('@/lib/workspace-db')
  try {
    return (await listRunGitHistory({ database: pool, membership: workspacePool }, scope.actor, scope.runId, scope.repoId,
      { ...(input?.cursor ? { cursor: input.cursor } : {}), limit: input?.limit ?? 20 })).value
  } catch (error) {
    if (input?.cursor && error instanceof CodingWorkspaceError && error.code === 'workspace_version_conflict') {
      throw new RpcConflictError(error.code, error)
    }
    throw error
  }
}

export async function getThreadGitTurnsImpl(scope: ThreadGitScope | null) {
  if (!scope) return null
  const { listRunGitTurns } = await import('@/lib/coding-workspace/git/service')
  const { workspacePool } = await import('@/lib/workspace-db')
  return listRunGitTurns({ database: pool, membership: workspacePool }, scope.actor, scope.runId, scope.repoId)
}

export async function getThreadGitTurnDiffImpl(
  scope: ThreadGitScope | null,
  readChain: (userId: string, runId: string) => Promise<ChainSummary>,
  input: { turnRunId?: string; live?: boolean; cursor?: string; limit?: number },
) {
  if (!scope) return null
  const { diffPage } = await import('@/lib/coding-workspace/diff/service')
  const { workspacePool } = await import('@/lib/workspace-db')
  const deps = { database: pool, membership: workspacePool }
  if (input.live || !input.turnRunId || input.turnRunId === scope.runId) {
    return diffPage(deps, scope.actor, scope.runId, scope.repoId,
      { selection: { source: 'working' }, ...(input.cursor ? { cursor: input.cursor } : {}), limit: input.limit })
  }
  const chain = await readChain(scope.actor.userId, scope.runId)
  if (!chain || !chain.attempts.some(attempt => attempt.runId === input.turnRunId)) return null
  return diffPage(deps, scope.actor, input.turnRunId, scope.repoId,
    { selection: { source: 'checkpoint' }, ...(input.cursor ? { cursor: input.cursor } : {}), limit: input.limit })
}

export async function listThreadGitCheckpointsImpl(scope: ThreadGitScope | null) {
  if (!scope) return null
  const { listRunCheckpoints } = await import('@/lib/coding-workspace/git/service')
  const { workspacePool } = await import('@/lib/workspace-db')
  return listRunCheckpoints({ database: pool, membership: workspacePool }, scope.actor, scope.runId, scope.repoId)
}

export async function listThreadEnvVarsImpl(readChain: (userId: string, runId: string) => Promise<ChainSummary>, input: { issueId: string | null; runId: string }) {
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  if (row.userId !== user.id || !row.workspaceId) throw new ActionFailureError('runNotFound')
  const scopeRef = (await readChain(user.id, row.id))?.rootRunId ?? row.id
  const { rows } = await pool.query<{ id: string; name: string; note: string; updatedAt: Date }>(
    `SELECT id,name,note,"updatedAt" FROM workspace_secrets WHERE "workspaceId"=$1 AND "scopeType"='thread' AND "scopeRef"=$2 ORDER BY name`, [row.workspaceId, scopeRef])
  return { env: rows.map(r => ({ id: r.id, name: r.name, note: r.note, updatedAt: r.updatedAt })) }
}

export async function setThreadEnvVarImpl(readChain: (userId: string, runId: string) => Promise<ChainSummary>, input: { issueId: string | null; runId: string; name: string; value: string }) {
  const name = z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(256).safeParse(input.name)
  const value = z.string().min(1).max(8192).safeParse(input.value)
  if (!name.success || !value.success) throw new ActionFailureError('validationGeneric')
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  if (row.userId !== user.id || !row.workspaceId) throw new ActionFailureError('runNotFound')
  const scopeRef = (await readChain(user.id, row.id))?.rootRunId ?? row.id
  return { env: await (await import('@/lib/secrets/thread-scope')).setThreadScopeSecret(user.id, row.workspaceId, scopeRef, { name: name.data, value: value.data }) }
}

export async function deleteThreadEnvVarImpl(readChain: (userId: string, runId: string) => Promise<ChainSummary>, input: { issueId: string | null; runId: string; name: string }) {
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  if (row.userId !== user.id || !row.workspaceId) throw new ActionFailureError('runNotFound')
  const scopeRef = (await readChain(user.id, row.id))?.rootRunId ?? row.id
  await (await import('@/lib/secrets/thread-scope')).deleteThreadScopeSecret(user.id, row.workspaceId, scopeRef, input.name)
  return { deleted: true }
}

export async function getReferencePreviewImpl(input: { issueId: string | null; runId: string; references: import('@/lib/thread-references-server').ThreadReference[] }) {
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  const refsMod = await import('@/lib/thread-references-server')
  const refs = z.array(refsMod.threadReference).max(20).safeParse(input.references)
  if (!refs.success) throw new ActionFailureError('validationGeneric')
  return { references: await refsMod.resolveThreadReferences(pool, user.id, row.workspaceId ?? null, refs.data) }
}

export async function getThreadCommandsImpl(input: { issueId: string | null; runId: string }) {
  const { row, user } = await readableThread(input.issueId, input.runId, threadColumns)
  if (row.userId !== user.id) throw new ActionFailureError('runNotFound')
  const result = await (await import('@/lib/thread-commands')).readThreadAvailableCommands(pool, user.id, row.id)
  if (!result) throw new ActionFailureError('runNotFound')
  return result
}

export async function getThreadReplyVersionsImpl(issueId: string | null, runId: string) {
  const { row, user } = await readableThread(issueId, runId, threadColumns)
  if (row.userId !== user.id) throw new ActionFailureError('runNotFound')
  return (await import('@/lib/thread-reply-versions')).readReplyVersions(pool, user.id, row.id)
}

export async function getThreadContinuationModelsImpl(issueId: string, runId: string) {
  const { row, user } = await readableThread(issueId, runId, threadIdentityColumns)
  const reader = await getWorkspaceReader()
  if (row.userId !== user.id || reader.id !== user.id) throw new ActionFailureError('runNotFound')
  return (await import('@/lib/thread-model-menu')).threadModelMenu(reader, reader[tokenWorkspace], issueId, row.id)
}

export async function getThreadNameImpl(runId: string): Promise<string | null> {
  const reader = await getWorkspaceReader()
  const parsed = z.uuid().safeParse(runId)
  if (!parsed.success) return null
  const source = (await citationSources(reader, [`[[run:${parsed.data}]]`], [], { includeReview: false }))[parsed.data]
  if (source?.kind !== 'run' || !source.issue) return null
  const key = source.issue.identifier ?? (source.issue.number === null ? null : `#${source.issue.number}`)
  return key ? `${key} ${source.issue.title}` : source.issue.title
}

export async function withOwnerThreadMachine<T>(
  issueId: string | null,
  runId: string,
  work: (user: { id: string }, row: { id: string; workspaceId: string | null }) => Promise<T>,
): Promise<T | null> {
  const { row, user } = await readableThread(issueId, runId, threadIdentityColumns)
  return row.userId === user.id ? work(user, row) : null
}


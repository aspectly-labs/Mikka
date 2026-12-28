import { readThreadRootRunId } from '@/lib/threads/read'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { citationSources } from '@/lib/coordinator/store'
import { pool } from '@/lib/db'
import { tokenWorkspace } from '@/lib/tokens/principal'
import { getUserId, getWorkspaceReader, readableThread, threadIdentityColumns } from './agents-auth'

export async function retryAllQuotaPausedRuns(): Promise<{ runId: string; retried: boolean }[]> {
  const userId = await getUserId()
  const { pausedQuotaRuns, retryQuotaPausedRun } = await import('@/lib/run-quota')
  const results: { runId: string; retried: boolean }[] = []
  for (const runId of await pausedQuotaRuns(userId)) {
    try { await retryQuotaPausedRun(userId, runId); results.push({ runId, retried: true }) }
    catch { results.push({ runId, retried: false }) }
  }
  return results
}

async function threadEnvScope(input: { issueId: string | null; runId: string }) {
  const { row, user } = await readableThread(input.issueId, input.runId, threadIdentityColumns)
  if (!row.workspaceId) throw new ActionFailureError('runNotFound')
  const scopeRef = await readThreadRootRunId(pool, user.id, row.id)
  if (!scopeRef) throw new ActionFailureError('runNotFound')
  return { userId: user.id, workspaceId: row.workspaceId, scopeRef }
}

export async function listThreadEnvVars(input: { issueId: string | null; runId: string }) {
  const { workspaceId, scopeRef } = await threadEnvScope(input)
  const { rows } = await pool.query<{ id: string; name: string; note: string; updatedAt: Date }>(
    `SELECT id,name,note,"updatedAt" FROM workspace_secrets WHERE "workspaceId"=$1 AND "scopeType"='thread' AND "scopeRef"=$2 ORDER BY name`, [workspaceId, scopeRef])
  return { env: rows.map(r => ({ id: r.id, name: r.name, note: r.note, updatedAt: r.updatedAt })) }
}

export async function setThreadEnvVar(input: { issueId: string | null; runId: string; name: string; value: string }) {
  const name = z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(256).safeParse(input.name)
  const value = z.string().min(1).max(8192).safeParse(input.value)
  if (!name.success || !value.success) throw new ActionFailureError('validationGeneric')
  const { userId, workspaceId, scopeRef } = await threadEnvScope(input)
  return { env: await (await import('@/lib/secrets/thread-scope')).setThreadScopeSecret(userId, workspaceId, scopeRef, { name: name.data, value: value.data }) }
}

export async function deleteThreadEnvVar(input: { issueId: string | null; runId: string; name: string }) {
  const { userId, workspaceId, scopeRef } = await threadEnvScope(input)
  await (await import('@/lib/secrets/thread-scope')).deleteThreadScopeSecret(userId, workspaceId, scopeRef, input.name)
  return { deleted: true }
}

export async function getReferencePreview(input: { issueId: string | null; runId: string; references: import('@/lib/thread-references-server').ThreadReference[] }) {
  const { row, user } = await readableThread(input.issueId, input.runId, threadIdentityColumns)
  const refsMod = await import('@/lib/thread-references-server')
  const refs = z.array(refsMod.threadReference).max(20).safeParse(input.references)
  if (!refs.success) throw new ActionFailureError('validationGeneric')
  return { references: await refsMod.resolveThreadReferences(pool, user.id, row.workspaceId ?? null, refs.data) }
}

export async function getThreadCommands(input: { issueId: string | null; runId: string }) {
  const { row, user } = await readableThread(input.issueId, input.runId, threadIdentityColumns)
  const result = await (await import('@/lib/thread-commands')).readThreadAvailableCommands(pool, user.id, row.id)
  if (!result) throw new ActionFailureError('runNotFound')
  return result
}

export async function getThreadReplyVersions(issueId: string | null, runId: string) {
  const { row, user } = await readableThread(issueId, runId, threadIdentityColumns)
  return (await import('@/lib/thread-reply-versions')).readReplyVersions(pool, user.id, row.id)
}

export async function getThreadContinuationModels(issueId: string, runId: string) {
  const { row, user } = await readableThread(issueId, runId, threadIdentityColumns)
  const reader = await getWorkspaceReader()
  if (reader.id !== user.id) throw new ActionFailureError('runNotFound')
  return (await import('@/lib/thread-model-menu')).threadModelMenu(reader, reader[tokenWorkspace], issueId, row.id)
}

export async function getThreadName(runId: string): Promise<string | null> {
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
): Promise<T> {
  const { row, user } = await readableThread(issueId, runId, threadIdentityColumns)
  return work(user, row)
}


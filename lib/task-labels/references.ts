import 'server-only'
import type { TaskLabelReferences } from '@mikka/protocol/task-labels'
import { and, asc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { db } from '@/lib/db'
import type { IssueMetadata } from '@/lib/issue-metadata'
import { ActionFailureError } from '@/lib/action-error'
import { workspaceIssueLabels } from './schema'

type LabelReader = Pick<typeof db, 'select'>
const columns = { id: workspaceIssueLabels.id, name: workspaceIssueLabels.name, color: workspaceIssueLabels.color }

function labelsByName(executor: LabelReader, workspaceId: string, names: string[]) {
  return executor.select({ ...columns, ordinality: sql<number>`requested.ordinality` })
    .from(sql`unnest(${sql.param(names)}::text[]) with ordinality as requested(name, ordinality)`)
    .innerJoin(workspaceIssueLabels, and(eq(workspaceIssueLabels.workspaceId, workspaceId),
      sql`lower(${workspaceIssueLabels.name}) = lower(requested.name)`))
    .orderBy(asc(sql`requested.ordinality`)).for('share', { of: workspaceIssueLabels, noWait: true })
}

function labelsById(executor: LabelReader, workspaceId: string, ids: string[]) {
  return executor.select(columns).from(workspaceIssueLabels)
    .where(and(eq(workspaceIssueLabels.workspaceId, workspaceId),
      sql`${workspaceIssueLabels.id} = any(${sql.param(ids)}::uuid[])`))
    .orderBy(asc(workspaceIssueLabels.id)).for('share', { noWait: true })
}

/** Compatibility names resolve within the already-admitted tenant. This never creates entities or writes colors.
 * Both sides are folded by the database, so a submitted name matches the registry under the server's collation
 * rather than JavaScript's contextual Unicode case conversion. */
export async function resolveTaskLabelNames(executor: LabelReader, workspaceId: string, raw: unknown): Promise<TaskLabelReferences> {
  const names = z.array(z.string().trim().min(1).max(40)).max(12).parse(raw)
  if (!names.length) return { labelIds: [], labels: [] }
  const rows = await labelsByName(executor, workspaceId, names)
  if (rows.length !== names.length) throw new ActionFailureError('issueMetadataInvalid')
  return labelReferences(rows)
}

/** Refuse foreign and deleted IDs before entering a writer, so actions return
 * their ordinary validation failure rather than leaking a database exception. */
export async function resolveTaskLabelIds(executor: LabelReader, workspaceId: string, raw: unknown): Promise<TaskLabelReferences> {
  const ids = [...new Set(z.array(z.uuid()).max(12).parse(raw))]
  if (!ids.length) return { labelIds: [], labels: [] }
  const rows = await labelsById(executor, workspaceId, ids)
  const byId = new Map(rows.map(row => [row.id, row]))
  if (ids.some(id => !byId.has(id))) throw new ActionFailureError('issueMetadataInvalid')
  return labelReferences(ids.map(id => byId.get(id)!))
}

type LabelRow = Awaited<ReturnType<typeof labelsById>>[number]
function labelReferences(rows: Iterable<LabelRow | undefined>): TaskLabelReferences {
  const byId = new Map<string, TaskLabelReferences['labels'][number]>()
  for (const row of rows) if (row && !byId.has(row.id)) byId.set(row.id, { name: row.name, color: row.color })
  return { labelIds: [...byId.keys()], labels: [...byId.values()] }
}

/** Resolve copies of already-parsed Task metadata together. Unknown legacy
 * snapshots are not a new label edit: they stay on the source, not the copy. */
export async function copyableTaskLabelReferences(executor: LabelReader, workspaceId: string, sources: ReadonlyArray<Pick<IssueMetadata, 'labels' | 'labelIds'>>): Promise<TaskLabelReferences[]> {
  const requests = sources.map(({ labels, labelIds }) => ({
    ids: labelIds ?? [],
    names: labels.slice(labelIds?.length ?? 0).map(label => label.name.trim()),
  }))
  const ids = [...new Set(requests.flatMap(request => request.ids))]
  const names = [...new Set(requests.flatMap(request => request.names))]
  const idRows = ids.length ? await labelsById(executor, workspaceId, ids) : []
  const nameRows = names.length ? await labelsByName(executor, workspaceId, names) : []
  const byId = new Map(idRows.map(row => [row.id, row]))
  const byName = new Map(nameRows.map(row => [names[Number(row.ordinality) - 1], row]))
  return requests.map(request => labelReferences([
    ...request.ids.map(id => byId.get(id)),
    ...request.names.map(name => byName.get(name)),
  ]))
}

export function invalidTaskLabelReference(error: unknown): boolean {
  for (let cause: unknown = error; cause && typeof cause === 'object'; cause = (cause as { cause?: unknown }).cause) {
    if ((cause as { constraint?: string }).constraint === 'issue_labels_workspace_reference') return true
  }
  return false
}

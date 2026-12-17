import 'server-only'
import type { TaskLabelReferences, WorkspaceTaskLabel } from '@mikka/protocol/task-labels'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { db } from '@/lib/db'
import { ActionFailureError } from '@/lib/action-error'
import { workspaceIssueLabels } from './schema'

/** Compatibility names resolve within the already-admitted tenant. This never creates entities or writes colors.
 * Both sides are folded by the database, so a submitted name matches the registry under the server's collation
 * rather than JavaScript's contextual Unicode case conversion. */
export async function resolveTaskLabelNames(executor: Pick<typeof db, 'select'>, workspaceId: string, raw: unknown): Promise<TaskLabelReferences> {
  const names = z.array(z.string().trim().min(1).max(40)).max(12).parse(raw)
  if (!names.length) return { labelIds: [], labels: [] }
  const rows = await executor.select({ id: workspaceIssueLabels.id, name: workspaceIssueLabels.name, color: workspaceIssueLabels.color })
    .from(sql`unnest(${sql.param(names)}::text[]) with ordinality as requested(name, ordinality)`)
    .innerJoin(workspaceIssueLabels, and(eq(workspaceIssueLabels.workspaceId, workspaceId),
      sql`lower(${workspaceIssueLabels.name}) = lower(requested.name)`))
    .orderBy(asc(sql`requested.ordinality`)).for('share', { of: workspaceIssueLabels, noWait: true })
  if (rows.length !== names.length) throw new ActionFailureError('issueMetadataInvalid')
  const labels = rows.filter((row, index) => rows.findIndex(other => other.id === row.id) === index)
  return { labelIds: labels.map(label => label.id), labels: labels.map(({ name, color }) => ({ name, color })) }
}

/** Refuse foreign and deleted IDs before entering a writer, so actions return
 * their ordinary validation failure rather than leaking a database exception. */
export async function resolveTaskLabelIds(executor: Pick<typeof db, 'select'>, workspaceId: string, raw: unknown): Promise<TaskLabelReferences> {
  const ids = [...new Set(z.array(z.uuid()).max(12).parse(raw))]
  if (!ids.length) return { labelIds: [], labels: [] }
  const rows = await executor.select({ id: workspaceIssueLabels.id, name: workspaceIssueLabels.name, color: workspaceIssueLabels.color }).from(workspaceIssueLabels)
    .where(and(eq(workspaceIssueLabels.workspaceId, workspaceId), inArray(workspaceIssueLabels.id, ids)))
    .orderBy(asc(workspaceIssueLabels.id)).for('share', { noWait: true })
  const byId = new Map(rows.map(row => [row.id, row]))
  if (ids.some(id => !byId.has(id))) throw new ActionFailureError('issueMetadataInvalid')
  return { labelIds: ids, labels: ids.map(id => { const { name, color } = byId.get(id)!; return { name, color } }) }
}

/** Canonicalize the labels a copy may carry forward. Legacy snapshots that no
 * longer resolve in the workspace registry are omitted instead of making the
 * copy fail; resolvable compatibility names become canonical IDs and snapshots. */
export async function copyableTaskLabelReferences(executor: Pick<typeof db, 'select'>, workspaceId: string, metadata: { labels: Array<{ name: string }>; labelIds?: string[] }): Promise<TaskLabelReferences> {
  const ids = [...new Set(z.array(z.uuid()).max(12).parse(metadata.labelIds ?? []))]
  const legacyNames = metadata.labels.slice(metadata.labelIds?.length ?? 0).map(label => label.name)
  const names = z.array(z.string().trim().min(1).max(40)).max(12).parse(metadata.labelIds ? legacyNames : metadata.labels.map(label => label.name))
  const byId = new Map<string, { id: string; name: string; color: WorkspaceTaskLabel['color'] }>()
  if (ids.length) {
    const rows = await executor.select({ id: workspaceIssueLabels.id, name: workspaceIssueLabels.name, color: workspaceIssueLabels.color }).from(workspaceIssueLabels)
      .where(and(eq(workspaceIssueLabels.workspaceId, workspaceId), inArray(workspaceIssueLabels.id, ids)))
      .for('share', { noWait: true })
    for (const row of rows) byId.set(row.id, row)
  }
  const byNameOrdinal = new Map<number, { id: string; name: string; color: WorkspaceTaskLabel['color'] }>()
  if (names.length) {
    const rows = await executor.select({ ordinality: sql<number>`requested.ordinality`, id: workspaceIssueLabels.id, name: workspaceIssueLabels.name, color: workspaceIssueLabels.color })
      .from(sql`unnest(${sql.param(names)}::text[]) with ordinality as requested(name, ordinality)`)
      .innerJoin(workspaceIssueLabels, and(eq(workspaceIssueLabels.workspaceId, workspaceId),
        sql`lower(${workspaceIssueLabels.name}) = lower(requested.name)`))
      .for('share', { of: workspaceIssueLabels, noWait: true })
    for (const row of rows) byNameOrdinal.set(Number(row.ordinality), row)
  }
  const labelIds: string[] = []
  const labels: TaskLabelReferences['labels'] = []
  const add = (row: { id: string; name: string; color: WorkspaceTaskLabel['color'] } | undefined) => {
    if (!row || labelIds.includes(row.id)) return
    labelIds.push(row.id)
    labels.push({ name: row.name, color: row.color })
  }
  for (const id of ids) add(byId.get(id))
  for (const [index] of names.entries()) add(byNameOrdinal.get(index + 1))
  return { labelIds, labels }
}
export function invalidTaskLabelReference(error: unknown): boolean {
  for (let cause: unknown = error; cause && typeof cause === 'object'; cause = (cause as { cause?: unknown }).cause) {
    if ((cause as { constraint?: string }).constraint === 'issue_labels_workspace_reference') return true
  }
  return false
}

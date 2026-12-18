import { z } from 'zod'
import type { JSONContent } from '@tiptap/core'
import { TASK_LABEL_COLORS } from '@mikka/protocol/task-labels'

export const LABEL_COLORS = TASK_LABEL_COLORS
export const labelSchema = z.object({ name: z.string().trim().min(1).max(40), color: z.enum(LABEL_COLORS) })
export const pullRequestSchema = z.object({
  url: z.url().max(500).refine(value => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/.test(value), 'issueMetadataInvalid'),
  state: z.enum(['open', 'draft', 'merged', 'closed']),
  title: z.string().max(256).optional(),
  /** Lines added and removed, as GitHub last reported them; absent on PRs stored before they were recorded. */
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
})
export const assigneeSchema = z.object({ kind: z.enum(['member', 'agent']), id: z.string().min(1).max(128), name: z.string().max(200), image: z.string().nullable() })
/** Execution delegation never grants task access or changes the human assignee. */
export const delegateSchema = z.object({ kind: z.enum(['agent', 'bot', 'profile']), id: z.string().min(1).max(128), name: z.string().max(200), image: z.string().nullable() })
/** The person's say on 受阻 (lib/task-blocked.ts): flagged, or cleared for the thread `runId`. */
export const blockFlagSchema = z.object({ blocked: z.boolean(), runId: z.string().max(128).nullable() })
export const metadataSchema = z.object({
  number: z.number().int().positive().optional(),
  assignee: assigneeSchema.nullable().default(null),
  delegate: delegateSchema.nullable().default(null),
  // Manual includes an explicit clear. An absent value predates dispatch assignment.
  delegateSelection: z.enum(['dispatch','manual']).optional(),
  project: z.string().trim().max(100).nullable().default(null),
  labels: z.array(labelSchema).max(12).default([]),
  /** Canonical workspace references. `labels` remains the server-derived display snapshot. */
  labelIds: z.array(z.uuid()).max(12).optional(),
  pullRequests: z.array(pullRequestSchema).max(10).default([]),
  parentId: z.uuid().nullable().default(null),
  blockedByIds: z.array(z.uuid()).max(100).default([]),
  relatedIds: z.array(z.uuid()).max(100).default([]),
  duplicateOfId: z.uuid().nullable().default(null),
  block: blockFlagSchema.nullable().default(null),
  dueDate: z.iso.date().nullable().default(null),
  estimate: z.number().int().min(0).max(100).nullable().default(null),
  favoriteUserIds: z.array(z.string().max(128)).max(200).default([]),
  subscriberUserIds: z.array(z.string().max(128)).max(200).default([]),
  deletedAt: z.iso.datetime().nullable().default(null),
})
export type IssueMetadata = z.infer<typeof metadataSchema>
export type IssueLabel = z.infer<typeof labelSchema>
export type IssuePullRequest = z.infer<typeof pullRequestSchema>
export type IssueDelegate = z.infer<typeof delegateSchema>

/** A named member owns the task when assigned; otherwise its admitted delegate provides the human-facing work owner. */
export function taskWorkOwner(metadata: Pick<IssueMetadata, 'assignee' | 'delegate'>) {
  return metadata.assignee ?? metadata.delegate
}

export const labelKey = (label: IssueLabel) => label.name.toLowerCase()
export const githubPullRequestKey = (url: string) => url.toLowerCase().replace(/\/$/, '')
export const pullRequestKey = (pr: IssuePullRequest) => pr.url.replace(/\/$/, '')

/** Keep independent edits. A concurrent change to the same entry is shown as saved for review. */
export function reconcileMetadataDraft<T extends IssueLabel | IssuePullRequest>(
  original: T[], draft: T[], latest: T[], key: (entry: T) => string, inputKey: string,
) {
  const entries = (items: T[]) => new Map(items.map(item => [key(item), item]))
  const before = entries(original)
  const edited = entries(draft)
  const current = entries(latest)
  function changedRemotely(id: string) {
    const previous = before.get(id)
    const saved = current.get(id)
    if (!previous || !saved) return previous !== saved
    return Object.keys({ ...previous, ...saved }).some(field => previous[field as keyof T] !== saved[field as keyof T])
  }
  const result = new Map(current)
  for (const id of new Set([...before.keys(), ...edited.keys()])) {
    if (changedRemotely(id)) continue
    const item = edited.get(id)
    if (item) result.set(id, item)
    else result.delete(id)
  }
  return { items: [...result.values()], inputChanged: changedRemotely(inputKey) }
}

/** Preserve old assignments without continuing to present an Agent as a person.
 * A deliberate modern delegate (including null) takes precedence over history. */
function canonicalMetadata(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const metadata = value as Record<string, unknown>
  const assignee = assigneeSchema.safeParse(metadata.assignee)
  if (!assignee.success || assignee.data.kind !== 'agent') return value
  return { ...metadata, assignee: null, delegate: Object.hasOwn(metadata, 'delegate') ? metadata.delegate : assignee.data }
}

export function issueRestoreDeadline(deletedAt: string): number {
  return Date.parse(deletedAt) + 30 * 86_400_000
}

export function readIssueMetadata(content: JSONContent): IssueMetadata {
  return inspectStoredIssueMetadata(content).metadata
}

/** Keep recovered values separate from the integrity of the stored document. */
export function inspectStoredIssueMetadata(content: JSONContent): { metadata: IssueMetadata; complete: boolean } {
  // The numbering trigger can add mikka.number to a pre-rename document.
  // Preserve its fields on restore, including explicit modern clears.
  const { mikka, orvilo } = content.attrs ?? {}
  const metadata = orvilo && mikka ? { ...orvilo, ...mikka, deletedAt: mikka.deletedAt ?? orvilo.deletedAt } : mikka ?? orvilo
  const canonical = canonicalMetadata(metadata)
  const parsed = metadataSchema.safeParse(canonical)
  if (parsed.success) return { metadata: parsed.data, complete: true }
  if (!canonical || typeof canonical !== 'object' || Array.isArray(canonical)) return { metadata: metadataSchema.parse({}), complete: false }
  // Default only invalid fields. A stale label must not clear an assignment or deadline.
  const valid = { ...canonical } as Record<string, unknown>
  for (const issue of parsed.error.issues) {
    const field = issue.path[0]
    if (typeof field === 'string') delete valid[field]
  }
  return { metadata: metadataSchema.parse(valid), complete: false }
}

/** A deletion change is not a label edit. Moving legacy labels into the
 * numbered document would make the registry trigger validate them as new. */
export function withIssueDeletion(content: JSONContent, deletedAt: string | null): JSONContent {
  const { mikka, orvilo, ...attrs } = content.attrs ?? {}
  // Indexed list filters read the numbered namespace. Promote missing fields
  // there, with explicit modern nulls taking priority over old values.
  const { labels, labelIds, ...legacy } = orvilo ?? {}
  if (labels !== undefined || labelIds !== undefined) attrs.orvilo = { labels, labelIds }
  return { ...content, attrs: { ...attrs, mikka: { ...legacy, ...mikka, deletedAt } } }
}

/** Inserts, including copies, must send labels through the workspace registry trigger. */
export function withNewIssueMetadata(content: JSONContent, metadata: IssueMetadata): JSONContent {
  const { orvilo: _legacy, ...attrs } = content.attrs ?? {}
  return { ...content, attrs: { ...attrs, mikka: canonicalMetadata(metadata) } }
}

export function withIssueMetadata(content: JSONContent, metadata: IssueMetadata): JSONContent {
  const { orvilo, ...attrs } = content.attrs ?? {}
  // The registry trigger compares only the numbered namespace. Preserve an
  // unchanged historical snapshot there as absent until an explicit label edit.
  if (attrs.mikka && orvilo?.labels && !Object.hasOwn(attrs.mikka, 'labels') && !Object.hasOwn(attrs.mikka, 'labelIds')) {
    const previous = readIssueMetadata(content)
    const { labels, labelIds, ...rest } = metadata
    if (JSON.stringify([labels, labelIds]) === JSON.stringify([previous.labels, previous.labelIds])) {
      const snapshot = { labels: orvilo.labels, ...(orvilo.labelIds !== undefined ? { labelIds: orvilo.labelIds } : {}) }
      return { ...content, attrs: { ...attrs, orvilo: snapshot, mikka: canonicalMetadata(rest) } }
    }
  }
  return withNewIssueMetadata(content, metadata)
}

export function issueWithMetadata<T extends { content: JSONContent }>(issue: T) {
  return { ...issue, metadata: readIssueMetadata(issue.content) }
}

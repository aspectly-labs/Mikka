import { and, not, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { issues } from '@/lib/db/schema'
import { TASK_LABEL_COLORS } from '@mikka/protocol/task-labels'
import type { TaskListFilters } from './task-list-page'
import { taskNotDeleted } from './issue-visibility-policy'

/** A task's Mikka metadata (lib/issue-metadata.ts), as the GIN index `issues_metadata_gin_idx` covers it. */
export const issueMetadataSql = sql`coalesce(${issues.content}->'attrs'->'mikka', ${issues.content}->'attrs'->'orvilo')`
const CLOSED = sql`array['done','canceled','duplicate']::text[]`

// Coalesce JSON before extracting text so an explicit modern null clears the legacy parent.
export function taskParentId(content: SQLWrapper = issues.content) {
  return sql`(coalesce(${content} #> '{attrs,mikka,parentId}', ${content} #> '{attrs,orvilo,parentId}') #>> '{}')`
}

const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`
/** Containment on the metadata, so the GIN index (jsonb_path_ops) answers it. */
const has = (value: Record<string, unknown>) => sql`${issueMetadataSql} @> ${json(value)}`
const anyOf = (parts: SQL[]) => parts.length === 1 ? parts[0] : or(...parts)!

const assignedTo = (ids: readonly string[]) => anyOf(ids.map(id => has({ assignee: { id } })))
/** readIssueMetadata discards the entire snapshot when one entry is invalid. */
function labelled(names: readonly string[]) {
  const labels = sql`coalesce(${issues.content} #> '{attrs,mikka,labels}', ${issues.content} #> '{attrs,orvilo,labels}')`
  const matches = anyOf(names.map(name => sql`lower(btrim(label->>'name')) = lower(${name})`))
  return sql`exists (
    select 1 from jsonb_array_elements(case when jsonb_typeof(${labels})='array' then ${labels} else '[]'::jsonb end) label
    having count(*) between 1 and 12
      and bool_and((jsonb_typeof(label->'name') = 'string'
        and length(btrim(label->>'name')) between 1 and 40
        and label->>'color' = any(${sql.param(TASK_LABEL_COLORS)}::text[])) is true)
      and bool_or(${matches})
  )`
}
const mentions = (userId: string) => sql`jsonb_path_exists(${issues.content}, '$.** ? (@.type == "mention" && @.attrs.id == $u)', jsonb_build_object('u', ${userId}::text))`
const follows = (userId: string) => has({ subscriberUserIds: [userId] })

/**
 * The list filters as one predicate on `issues`, applied before LIMIT and to the cursor's anchor, so a page never
 * misses an older matching task. `me` is the reader. Returns undefined when nothing narrows the list.
 */
export function taskListFilterPredicate(filters: TaskListFilters, userId: string): SQL | undefined {
  const people = (values: readonly string[]) => [...new Set(values.map(value => value === 'me' ? userId : value))]
  const properties: SQL[] = []
  if (filters.assignee) properties.push(assignedTo(people(filters.assignee)))
  if (filters.creator) properties.push(sql`${issues.userId} = any(${sql.param(people(filters.creator))}::text[])`)
  if (filters.labels) properties.push(labelled(filters.labels))
  if (filters.dueBefore || filters.dueAfter) properties.push(and(
    sql`(${issueMetadataSql}->>'dueDate') is not null`,
    filters.dueBefore ? sql`(${issueMetadataSql}->>'dueDate') <= ${filters.dueBefore}` : undefined,
    filters.dueAfter ? sql`(${issueMetadataSql}->>'dueDate') >= ${filters.dueAfter}` : undefined,
  )!)
  if (filters.hasPr !== undefined) {
    const withPr = sql`jsonb_array_length(coalesce(${issueMetadataSql}->'pullRequests', '[]'::jsonb)) > 0`
    properties.push(filters.hasPr ? withPr : not(withPr))
  }
  if (filters.relation) properties.push({
    blocked: sql`jsonb_array_length(coalesce(${issueMetadataSql}->'blockedByIds', '[]'::jsonb)) > 0`,
    related: sql`jsonb_array_length(coalesce(${issueMetadataSql}->'relatedIds', '[]'::jsonb)) > 0`,
    duplicate: sql`(${issueMetadataSql}->>'duplicateOfId') is not null`,
    child: sql`${taskParentId()} is not null`,
    // A parent in the same tree: the child's owner is the parent's (app/actions/issues.ts inParent).
    parent: sql`exists (select 1 from ${issues} c where c."workspaceId" = ${issues.workspaceId} and c."userId" = ${issues.userId}
      and ${taskParentId(sql`c.content`)} = ${issues.id}::text
      and ${taskNotDeleted(sql`c.content`)})`,
  }[filters.relation])
  if (filters.subscribed !== undefined) properties.push(filters.subscribed ? follows(userId) : not(follows(userId)))

  const narrow: (SQL | undefined)[] = [properties.length ? (filters.match === 'any' ? anyOf(properties) : and(...properties)) : undefined]
  switch (filters.view) {
    case 'assigned': narrow.push(assignedTo([userId])); break
    case 'created': narrow.push(sql`${issues.userId} = ${userId}`); break
    case 'mentioned': narrow.push(mentions(userId)); break
    case 'forYou': narrow.push(and(sql`not (${issues.status} = any(${CLOSED}))`, or(assignedTo([userId]), mentions(userId), follows(userId)))); break
  }
  if (filters.hideClosedChildren) narrow.push(sql`not (${taskParentId()} is not null and ${issues.status} = any(${CLOSED}))`)
  const present = narrow.filter((part): part is SQL => part !== undefined)
  return present.length ? and(...present) : undefined
}

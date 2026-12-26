import type { ActivityActorView } from './activity-actor-view'
import type { ThreadMessage, ThreadRecord } from './task-discussion'
import { isDeletedMessage, visibleThreadMessages } from './task-comments/contract'

export type IssueActivityEvent = {
  id: string
  at: string
  /** Capy's issue events, as they apply to a task (labels are not an activity event in Capy). */
  kind: 'created' | 'status' | 'priority' | 'title' | 'description' | 'assigned' | 'unassigned' | 'subtask' | 'parent' | 'relation' | 'pull' | 'unsupported' | 'dueDateChanged' | 'projectChanged' | 'estimateChanged'
  status?: string
  priority?: string
  title?: string
  /** The other task a clause names (a sub-task, the parent, a related task). Absent when it is about the page's own task. */
  targetId?: string
  /** That task's identifier, when the event itself knows it. */
  code?: string
  dueDate?: string | null
  estimate?: number | null
  assigneeName?: string
  /** Kept for data: a delegate is said the same way as an assignee, as Capy's assignees include its threads. */
  assignmentTarget?: 'delegate'
  /** `relation`: which relation, and whether it was removed. `parent`: removed when `targetId` is absent. */
  relation?: 'blockedBy' | 'related'
  removed?: boolean
  /** `pull`: the pull request the clause names and what happened to it. */
  pull?: { label: string; href: string; title?: string; action: 'linked' | 'unlinked' | 'merged' }
  source?: { kind: 'revision'; id: string; revision: number; runId?: string | null } | { kind: 'subtask'; id: string }
  /** `type:id` of whoever made the change; null for rows from before MIK-17 and for subtasks. */
  actorKey?: string | null
  /** Who made the change, as the server resolved it; the sentence starts with them, as Capy's does. */
  actor?: ActivityActorView | null
}

/** Time of the source event, then stable identity. Equal clocks cannot reorder
 * when another entry point fetched the same sources in a different sequence. */
export function chronologicalActivity<T extends { id: string; at: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id))
}

export type FactoryStageComment = { threadId: string; messageId: string }

type ActivityDiscussion = { id: string; thread: ThreadRecord; actor?: 'bot' }

/** A stage has one Bot-written comment. Older stages share a Yjs thread:
 * retain the actual reply target; legacy replies follow document order.
 * Only the recorded source pair identifies a Bot update. */
export function taskActivityThreads(threads: readonly ThreadRecord[], stageComments: readonly FactoryStageComment[] = []): ActivityDiscussion[] {
  const byThread = new Map<string, Set<string>>()
  for (const { threadId, messageId } of stageComments) {
    const ids = byThread.get(threadId)
    if (ids) ids.add(messageId)
    else byThread.set(threadId, new Set([messageId]))
  }
  return threads.flatMap(thread => {
    const ids = byThread.get(thread.id)
    if (!ids || !thread.messages.some(message => ids.has(message.id))) return [{ id: thread.id, thread }]
    const groups: ActivityDiscussion[] = []
    const stages = new Map<string, ActivityDiscussion>()
    for (const message of thread.messages) {
      const isStage = ids.has(message.id)
      const target = message.replyToMessageId ? stages.get(message.replyToMessageId) : undefined
      const previous = target ?? groups.at(-1)
      if (previous && !isStage) {
        previous.thread.messages.push(message)
        continue
      }
      const group: ActivityDiscussion = {
        id: isStage ? `discussion:${thread.id}:${message.id}` : thread.id,
        thread: { ...thread, author: message.author, createdAt: message.at, messages: [message] },
        ...(isStage ? { actor: 'bot' } : {}),
      }
      groups.push(group)
      if (isStage) stages.set(message.id, group)
    }
    return groups
  })
}

export type TaskDiscussionEvent = {
  actor?: 'bot'
  kind: 'comment' | 'reply'
  id: string
  threadId: string
  messageId: string
  author: string
  authorId: string | null
  body: string
  at: string
  resolved: boolean
  /** Shown as 「已编辑」 (Workspace.activity.commentEdited). */
  editedAt?: string
  /** A tombstone: an empty body shown as 「评论已删除」 (Workspace.activity.commentDeleted). */
  deleted?: true
  /** Inline task files (lib/task-comments/contract.ts). */
  attachments?: NonNullable<ThreadMessage['attachments']>
}

export type TaskActivityFact =
  | { kind: 'history'; id: string; at: string; event: IssueActivityEvent }
  | TaskDiscussionEvent

/** Read each discussion from its Yjs identity. Reply/resolve still address
 * that thread; transcript and Factory commands never receive these ids. */
export function taskDiscussionEvents(discussion: ActivityDiscussion | readonly ThreadRecord[]): TaskDiscussionEvent[] {
  if (!('thread' in discussion)) return discussion.flatMap(thread => taskDiscussionEvents({ id: thread.id, thread }))
  const { thread } = discussion
  // A deleted reply is dropped; a deleted first comment stays as a tombstone while its thread has replies.
  return visibleThreadMessages(thread).map((message, i) => {
    const deleted = isDeletedMessage(message)
    return {
      ...(i === 0 && discussion.actor ? { actor: discussion.actor } : {}),
      kind: i === 0 ? 'comment' : 'reply',
      id: `discussion:${thread.id}:${message.id}`, threadId: thread.id, messageId: message.id,
      author: message.author, authorId: message.authorUserId ?? null,
      body: deleted ? '' : message.body, at: message.at, resolved: thread.resolved,
      ...(message.editedAt && !deleted ? { editedAt: message.editedAt } : {}),
      ...(deleted ? { deleted: true } : {}),
      ...(message.attachments?.length && !deleted ? { attachments: message.attachments } : {}),
    }
  })
}

export function taskActivityFacts(history: readonly IssueActivityEvent[], threads: readonly ThreadRecord[], stageComments: readonly FactoryStageComment[] = []): TaskActivityFact[] {
  return chronologicalActivity<TaskActivityFact>([
    ...history.map(event => ({ kind: 'history' as const, id: `history:${event.id}`, at: event.at, event })),
    ...taskActivityThreads(threads, stageComments).flatMap(taskDiscussionEvents),
  ])
}

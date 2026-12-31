import { TASK_TITLE_MAX } from './task-title-input'

/** Convert an automation description or the Bot's brief into a task document. */
export function backlogTaskDraft(title: string, description: string) {
  const text = description.trim() || title.trim()
  return {
    title: title.trim() || text.split(/\r?\n/, 1)[0]!.slice(0, TASK_TITLE_MAX).trim(),
    content: { type: 'doc', content: text.split(/\r?\n/).map(line => ({
      type: 'paragraph', ...(line ? { content: [{ type: 'text', text: line }] } : {}),
    })) },
    status: 'todo' as const, priority: 'normal' as const,
  }
}
